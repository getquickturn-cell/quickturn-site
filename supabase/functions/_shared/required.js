/**
 * The missing-field rules, as the Edge Functions see them, plus the text a mechanic gets asked.
 *
 * Why this is a second copy of rules that already live in `app/js/core.js`: the browser app and
 * the Edge Functions are two different runtimes with no shared module path between them. Deno
 * and esbuild will both happily resolve `../../app/js/core.js` from here, but the deploy does
 * not -- `supabase/deploy.sh` runs `functions deploy --use-api`, which uploads a file set and
 * bundles it server-side, and a path that walks up out of `supabase/` is not in that set. That
 * failure would land on whoever next runs the deploy, not on whoever wrote the import.
 *
 * So the duplication is deliberate, and `core.test.mjs` is what makes it safe: it runs this
 * file and `core.js`'s `missingFields` over the same matrix of jobs and fails if they ever
 * disagree. Change the rules in one place and the suite tells you about the other. Do not
 * "fix" this by importing across -- the test is the link, not the import.
 *
 * Plain .js rather than .ts for one reason: `npm test` can import it directly, which is what
 * lets that sync check exist at all.
 */

/** Matches `core.js`'s `num`: blank, text and NaN all become 0. */
const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };

/** Matches `core.js`'s `pricesInProse`. */
export function pricesInProse(job) {
  const text = [job.work, job.note].map((v) => String(v || '')).join('\n');
  const found = [
    ...text.matchAll(/\$\s?\d[\d,]*(?:\.\d{1,2})?/g),
    ...text.matchAll(/\b\d[\d,]*(?:\.\d{1,2})?\s*(?:dollars?|bucks)\b/gi),
  ].map((m) => m[0].trim());
  return [...new Set(found)];
}

/** Matches `core.js`'s `missingFields`. Keep the two in step; the test suite checks that. */
export function missingFields(job) {
  const keys = [];
  if (!String(job.billTo || '').trim()) keys.push('billTo');
  if (!String(job.work || '').trim()) keys.push('work');

  const flatCharge = (job.extras || []).some((x) => num(x.amount));
  if (!num(job.laborHours) && !flatCharge) keys.push('labor');

  if (!String(job.date || '').trim()) keys.push('date');
  if (!String(job.po || '').trim() && !job.noPo) keys.push('po');

  for (const part of (job.parts || [])) {
    if (part.customerSupplied) continue;
    if (String(part.desc || '').trim() && !num(part.cost)) {
      keys.push('partCost');
      break;
    }
  }

  if (pricesInProse(job).length) keys.push('prosePrices');

  return keys;
}

/**
 * What to ask a mechanic for, in words they can answer from a truck seat.
 *
 * Nothing like the review screen's labels. "a PO number, or the no-PO box ticked" describes a
 * checkbox on a screen the mechanic has never seen; over text it has to say what to type back.
 *
 * `prosePrices` is absent on purpose, and it is the whole reason this is a lookup rather than
 * the key list. That one fires when the mechanic DID say a price and our parser left it sitting
 * in the description -- asking them to send it again would be asking them to fix our bug, and
 * they would reasonably send the same words back. A human sorts that one out.
 */
const ASK_FOR = {
  billTo: 'Who to bill',
  work: 'What you did',
  labor: 'Hours worked, or a flat price',
  date: 'What day you did it',
  po: 'PO number (or reply NO PO)',
  partCost: 'Cost of each part',
};

/**
 * The parts a mechanic could actually put a price on: described, not priced, not their customer's.
 *
 * Named in the text rather than asked for as a group. "Cost of each part" reads fine on a screen
 * next to the list, but over SMS the mechanic cannot see the list -- they get asked about "each
 * part" on a job where they mentioned four things and priced two, and have to guess which two
 * are wanted. Guessing wrong means another round trip.
 */
export function partsNeedingCost(job) {
  return ((job && job.parts) || [])
    .filter((p) => !p.customerSupplied && String(p.desc || '').trim() && !num(p.cost))
    .map((p) => String(p.desc).trim());
}

/**
 * Strip a part description back to characters that are certainly in GSM-7.
 *
 * These descriptions come out of the AI, so they can carry a curly quote or a degree sign that
 * nothing in our code put there. One such character flips the whole message to UCS-2, cutting a
 * segment from 160 characters to 70 -- so an unsanitised part name does not just look odd, it
 * silently triples what the text costs.
 */
const gsmSafe = (text) => String(text)
  .replace(/[^A-Za-z0-9 .,=/()&+:'?!-]/g, ' ')
  .replace(/[ ]+/g, ' ')
  .trim();

const andList = (items) => (items.length < 2
  ? (items[0] || '')
  : items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1]);

/**
 * Name the parts when naming them helps, fall back to the group when it would not.
 *
 * Past three parts the list stops being an instruction and becomes a paragraph, and a long
 * enough list pushes the text into a second segment for no added clarity.
 */
function partCostLabel(job) {
  const names = partsNeedingCost(job).map((d) => gsmSafe(d).slice(0, 28)).filter(Boolean);
  if (!names.length || names.length > 3) return ASK_FOR.partCost;
  const label = 'Cost of the ' + andList(names);
  return label.length > 95 ? ASK_FOR.partCost : label;
}

/** The subset of `missingFields` worth texting a mechanic about, in asking order. */
export const askable = (keys) => (keys || []).filter((k) => ASK_FOR[k]);

/**
 * The reply itself, or '' when there is nothing a mechanic could usefully answer.
 *
 * Deliberately GSM-7 only -- no em-dash, no curly quotes. One non-GSM character flips the whole
 * message to UCS-2 and halves it from 160 characters a segment to 70, which turns a one-part
 * text into three and bills accordingly.
 *
 * Returning '' rather than a vague "something is missing" matters: a text that does not say
 * what to send trains mechanics to ignore the next one.
 *
 * Labels keep their own capitals after the colon. Lower-casing them read slightly better for
 * "Who to bill" and wrecked the two that carry real capitals: "PO number" became "po number",
 * and a named part became "donaldson heavy duty filter".
 */
export function askText(keys, job) {
  const ask = askable(keys);
  if (!ask.length) return '';

  const label = (key) => (key === 'partCost' ? partCostLabel(job || {}) : ASK_FOR[key]);

  const head = 'QuickTurn: almost got your invoice.';
  if (ask.length === 1) {
    return `${head} Still need: ${label(ask[0])}. Just text us back. Thanks, we appreciate it!`;
  }
  const list = ask.map((k, i) => `${i + 1}. ${label(k)}`).join('\n');
  return `${head} Still need:\n${list}\nJust text us back with these. Thanks, we appreciate it!`;
}
