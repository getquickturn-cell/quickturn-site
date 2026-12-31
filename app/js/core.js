/**
 * QuickTurn invoice math and formatting.
 *
 * Pure functions only: no DOM, no network, no clock reads except through an injectable `at`.
 * That is what lets core.test.mjs check them, and it is why this file is separate from the UI.
 * The money rules here are the ones a mechanic would recognise.
 */

/** Parse anything a form gives us into a number. Blank, text and NaN all become 0. */
export const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };

/** Round to whole cents, half away from zero. Math.round(-0.5) rounds toward zero, which
 *  would change the sign behaviour on a credit line. */
export const cents = (n) => (n < 0 ? -Math.round(-n * 100) : Math.round(n * 100)) / 100;

/** Format for display: 1468.26 -> "$1,468.26". */
export const money = (n) =>
  (n < 0 ? '-' : '') + '$' + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * Today's date as YYYY-MM-DD in the mechanic's own timezone, not UTC.
 *
 * The old page used `new Date().toISOString().slice(0,10)`, which is UTC. In Mountain Time that
 * is the wrong day for every job finished after 5pm (6pm in summer) — the most common time to
 * write up a day's work.
 */
export const today = (tz = 'America/Denver', at = Date.now()) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(at));
  const get = (type) => (parts.find((x) => x.type === type) || {}).value || '';
  return get('year') + '-' + get('month') + '-' + get('day');
};

/** Every number a mechanic may text from, normalised, with blanks and duplicates dropped. */
export const smsPhonesOf = (p) => [...new Set(
  [p.textFrom, p.textFrom2, p.textFrom3, p.phone].map(normPhone).filter(Boolean),
)];

/**
 * Other mechanics already claiming one of this mechanic's numbers.
 *
 * Two profiles with the same number is not a tidiness problem, it decides money. sms-inbound
 * matches an incoming text with `limit 1` and no ordering, so the database returns whichever
 * row it likes and that can differ between texts -- meaning the same mechanic's job bills at
 * one labor rate today and another tomorrow, and the CSV goes to whichever email came back.
 *
 * It has happened: two "RF Repair" profiles shared a number while disagreeing about both
 * ($115 against $125, two different inboxes). Nothing warned anyone, and it was only found by
 * reading the live table. A wrong rate on a sent invoice cannot be taken back.
 *
 * Archived profiles still count. Archiving does not clear the number -- the row is rebuilt
 * from the profile on every save -- so an archived duplicate collides exactly as hard.
 */
export function phoneClashes(profile, profiles) {
  const mine = new Set(smsPhonesOf(profile || {}));
  if (!mine.size) return [];

  const out = [];
  for (const other of (profiles || [])) {
    if (!other || other.id === (profile && profile.id)) continue;
    const shared = smsPhonesOf(other).filter((n) => mine.has(n));
    if (shared.length) {
      out.push({
        id: other.id,
        businessName: String(other.businessName || 'Unnamed mechanic'),
        archived: !!other.archived,
        numbers: shared,
      });
    }
  }
  return out;
}

/** Normalise a US phone to E.164, the form Twilio sends and `mechanics.sms_phone` stores. */
export const normPhone = (v) => {
  const digits = String(v || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return '+' + digits;
};

// ---------------------------------------------------------------------------
// Team-wide settings
// ---------------------------------------------------------------------------

/**
 * The settings that belong to the team rather than to one mechanic.
 *
 * Right now that is one thing: whether a new job texts the team, and which numbers it texts.
 * Deliberately not part of a profile -- "page us when work comes in" is a decision about how
 * QuickTurn is staffed, not about what a mechanic charges, and five mechanics would otherwise
 * mean five copies of it that could disagree.
 */

/**
 * A settings object from the cloud, forced into the shape the UI binds to.
 *
 * The column is jsonb, written by whichever version of this app was deployed at the time, so
 * what comes back is not guaranteed to have the fields this version expects. A null where an
 * array is expected is a blank settings screen rather than a missing setting, so every field is
 * coerced here and nowhere else.
 */
export const readSettings = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  return {
    notifyOnNewJob: !!d.notifyOnNewJob,
    notifyNumbers: (Array.isArray(d.notifyNumbers) ? d.notifyNumbers : [])
      .map((n) => String(n == null ? '' : n)),

    // Both of these default off, and `!!` is what guarantees it: a settings row written before
    // these existed has no such key, and an absent key has to mean off. Defaulting either one
    // on would switch automatic texting -- or automatic sending -- on for a live pilot the next
    // time the app loaded, which is not a thing to discover by surprise.
    //
    // autoAskMissing  texts the mechanic back for the fields their job is missing.
    // autoPilot       drafts, checks and sends the invoice with nobody looking at it. The pilot
    //                 hand-checks every invoice, so this deliberately contradicts the pilot and
    //                 is off until somebody decides otherwise.
    autoAskMissing: !!d.autoAskMissing,
    autoPilot: !!d.autoPilot,
  };
};

export const blankSettings = () => readSettings(null);

/**
 * The numbers a new-job alert will actually reach.
 *
 * Stricter than `normPhone`, which will hand back `+1234567` for a half-typed number. Twilio
 * rejects that, so a list that merely looks filled in would alert nobody -- and the whole point
 * of the alert is that somebody finds out. Only a real ten-digit US number survives, and
 * Settings shows this list back so a number that did not is visible rather than silently gone.
 */
export const alertNumbers = (s) => [...new Set(
  ((s && Array.isArray(s.notifyNumbers)) ? s.notifyNumbers : [])
    .map(normPhone)
    .filter((n) => /^\+1\d{10}$/.test(n)),
)];

export const blankProfile = (id) => ({
  id, businessName: 'New mechanic', ownerName: '', phone: '', email: '', address: '',
  // The numbers this mechanic may text from: their own, a spouse's, a helper's. A text
  // from a number on none of them reaches nobody, and the job is lost.
  textFrom: '', textFrom2: '', textFrom3: '',
  laborRate: 125, driveRate: 90, roadCallFee: 150, afterHoursFee: 0, partsMarkup: 25, partsTax: 7.25,
  // Some states tax repair labor as well as parts (Utah, for one). Off by default: parts only.
  taxLabor: false,
  // How this mechanic's own invoices are laid out, so QuickTurn's look like theirs (Dec 2026, after
  // RF Repair's bookkeeper found ours unrecognisable). Defaults keep QuickTurn's original layout.
  //   laborItem / partsItem  the product/service names their invoices use ("Repair", "Parts");
  //                          QuickBooks lines go to the item of that name, so use theirs exactly.
  //   workOnLabor            the write-up of the work goes in the labor line's description.
  //   lumpParts              all parts as one line listing what went in, not a line per part.
  laborItem: 'Labor', partsItem: 'Parts', workOnLabor: false, lumpParts: false,
  /**
   * Whether sales tax is switched on in THIS mechanic's QuickBooks: '' unknown, 'on', 'off'.
   *
   * It decides what their invoice email tells them to do with the CSV, and the two answers are
   * opposites. QuickBooks refuses to import an invoice CSV at all while sales tax is on -- its
   * own limit, nothing to do with the file -- so telling a tax-on mechanic to "import straight
   * into QuickBooks" sends them to an error and leaves them thinking QuickTurn is broken.
   *
   * Unknown by default, and unknown has to stay the safe wording rather than the optimistic
   * one: every mechanic already set up has no answer recorded, and guessing "off" for them is
   * exactly the wrong advice for the ones this matters to.
   */
  qbSalesTax: '',
  shopSupplies: 0, terms: 'Due on receipt', nextNumber: 1001, payInstructions: '',
  // Put away rather than removed. Deleting a mechanic would cascade their invoices out of the
  // database, so nothing in the app deletes one.
  archived: false,
});

export const blankJob = (date) => ({
  // `noPo` is the mechanic saying this job has none, which is different from nobody having
  // looked yet. The spec requires a PO; MVP 3 allows "don't know" for it. Both hold if what
  // is required is an answer rather than a number.
  date: date || today(), po: '', noPo: false, billTo: '', billContact: '', billAddress: '', unit: '',
  vehicle: '', vin: '', mileage: '', work: '', laborHours: '', driveHours: '', roadCall: false,
  // Both blank/false unless the mechanic says so for this job. `terms` empty means "use the
  // terms in their Settings" -- see termsOf().
  afterHours: false, terms: '',
  includeSupplies: true, note: '', parts: [], extras: [],
});

/**
 * The payment terms on one invoice: what the mechanic said for this job ("net 15 on this one")
 * if anything, else the terms in their Settings, else "Due on receipt".
 *
 * Before this existed the job had no terms of its own, so a mechanic who said "Net 15" in a voice
 * memo got their default printed on the invoice and sent to QuickBooks anyway.
 */
export const termsOf = (p, j) =>
  String((j && j.terms) || '').trim() || String((p && p.terms) || '').trim() || 'Due on receipt';

/**
 * Days until due from free-text terms: "Due on receipt" 0, "Net 15" 15, "due in 30 days" 30,
 * "two weeks" 14. null when the words carry no number of days QuickTurn can trust.
 * functions/quickbooks imports this one, so the app, the CSV and QuickBooks agree on a due date.
 */
export function dueDays(terms) {
  const t = String(terms ?? '').toLowerCase().trim();
  if (!t || /receipt|upon|on completion|immediate|cash|cod\b/.test(t)) return 0;
  const words = { one: 1, two: 2, three: 3, four: 4, six: 6 };
  const wk = t.match(/\b(\d+|one|two|three|four|six)\s*weeks?\b/);
  if (wk) return 7 * (words[wk[1]] ?? Number(wk[1]));
  const n = t.match(/\b(\d{1,3})\b/);
  return n ? Number(n[1]) : null;
}

/** Due date (YYYY-MM-DD) for a job date and terms; the job date itself when no days are known. */
export function dueDateOf(date, terms) {
  const d = String(date || '').slice(0, 10);
  const days = dueDays(terms);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !days) return d;
  const at = new Date(d + 'T00:00:00Z');
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/**
 * Price one job against one mechanic's rates.
 *
 * The rules, each of which a mechanic would recognise:
 *  - Parts markup applies per unit, rounded to the cent, then multiplied by quantity. That is
 *    the order a parts counter quotes in; the other order differs by a cent on odd quantities.
 *  - Sales tax applies only to the marked-up parts subtotal. Labor, drive time, road calls and
 *    shop supplies are not taxed.
 *  - A blank row the mechanic or the AI left behind is not a line item.
 *
 * Every line amount is rounded to the cent as it is built. The old page left labor and drive
 * time unrounded, so a subtotal could carry float dust like 387.15000000000003 — invisible
 * behind toFixed(2) but real in the total written to the database. Totals here can therefore
 * differ from the old page by a cent on fractional-rate jobs; this is the correct of the two.
 */
export function calc(p, j) {
  const lines = [];
  const laborHours = num(j.laborHours);
  const driveHours = num(j.driveHours);

  const laborName = String(p.laborItem || '').trim() || 'Labor';
  const partsName = String(p.partsItem || '').trim() || 'Parts';
  if (laborHours) lines.push({
    tag: 'LABOR', kind: laborName,
    desc: (p.workOnLabor && workWriteUp(j)) || laborName, qty: laborHours, unit: 'hr',
    rate: num(p.laborRate), amount: cents(laborHours * num(p.laborRate)), taxable: !!p.taxLabor,
  });

  if (driveHours) lines.push({
    tag: 'DRIVE', kind: 'Drive time', desc: 'Drive time', qty: driveHours, unit: 'hr',
    rate: num(p.driveRate), amount: cents(driveHours * num(p.driveRate)), taxable: false,
  });

  if (j.roadCall && num(p.roadCallFee)) lines.push({
    tag: 'CALL', kind: 'Road call', desc: 'Road-call / dispatch fee', qty: 1, unit: '',
    rate: num(p.roadCallFee), amount: cents(num(p.roadCallFee)), taxable: false,
  });

  // On top of the road call, not instead of it: mechanics quote the after-hours / emergency
  // call-out as its own charge. Nothing is billed when they have no fee set -- QuickTurn never
  // invents a price -- and the review screen says so.
  if (j.afterHours && num(p.afterHoursFee)) lines.push({
    tag: 'AFTER', kind: 'After-hours call-out', desc: 'After-hours / emergency call-out', qty: 1,
    unit: '', rate: num(p.afterHoursFee), amount: cents(num(p.afterHoursFee)), taxable: false,
  });

  let partsTotal = 0;
  const markup = 1 + num(p.partsMarkup) / 100;
  for (const part of (j.parts || [])) {
    if (!part.desc && !num(part.cost)) continue;
    const qty = num(part.qty) || 1;

    // A part the customer bought themselves is listed but not billed: they already paid for it,
    // and charging again -- which is what happened before this existed -- is the kind of error
    // that costs a customer rather than a few dollars. It is kept on the invoice at zero so the
    // work is fully recorded: a fleet's maintenance history wants to know a starter went in.
    // No markup and no tax either, since the mechanic never bought it to resell.
    if (part.customerSupplied) {
      lines.push({
        tag: 'PARTS', kind: partsName, desc: (part.desc || 'Part') + ' \u2014 customer supplied',
        qty, unit: '', rate: 0, amount: 0, taxable: false,
      });
      continue;
    }

    const each = cents(num(part.cost) * markup);
    const amount = cents(qty * each);
    partsTotal = cents(partsTotal + amount);
    lines.push({
      tag: 'PARTS', kind: partsName, desc: part.desc || 'Part', qty, unit: '',
      rate: each, amount, taxable: true,
    });
  }

  // One parts line for mechanics who bill parts that way: what went in, one per line of the
  // description, with the customer's own parts named but not charged.
  if (p.lumpParts) {
    const parts = lines.filter((l) => l.tag === 'PARTS');
    if (parts.length > 1) {
      const desc = parts.map((l) => (l.qty > 1 ? `${l.desc} (x${l.qty})` : l.desc)).join('\n');
      const at = lines.indexOf(parts[0]);
      const rest = lines.filter((l) => l.tag !== 'PARTS');
      rest.splice(at, 0, {
        tag: 'PARTS', kind: partsName, desc, qty: 1, unit: '', rate: partsTotal, amount: partsTotal,
        taxable: partsTotal > 0,
      });
      lines.length = 0;
      lines.push(...rest);
    }
  }

  if (j.includeSupplies && num(p.shopSupplies)) lines.push({
    tag: 'SUPPLY', kind: 'Shop supplies', desc: 'Shop supplies', qty: 1, unit: '',
    rate: num(p.shopSupplies), amount: cents(num(p.shopSupplies)), taxable: false,
  });

  for (const extra of (j.extras || [])) {
    if (!extra.desc && !num(extra.amount)) continue;
    lines.push({
      tag: 'OTHER', kind: 'Other', desc: extra.desc || 'Charge', qty: 1, unit: '',
      rate: num(extra.amount), amount: cents(num(extra.amount)), taxable: false,
    });
  }

  const subtotal = cents(lines.reduce((sum, l) => sum + l.amount, 0));
  // Tax every line marked taxable: the parts, plus labor for a mechanic whose state taxes it.
  const taxed = lines.reduce((sum, l) => sum + (l.taxable ? l.amount : 0), 0);
  const tax = cents(taxed * num(p.partsTax) / 100);
  return { lines, subtotal, tax, total: cents(subtotal + tax), partsTotal };
}

/**
 * The work write-up for a labor line, the way mechanics who put it there write it:
 * "Unit 14:" (or the truck's name) on its own line, then the work.
 */
export function workWriteUp(j) {
  const work = String((j && j.work) || '').trim();
  if (!work) return '';
  const unit = String((j && j.unit) || '').trim();
  return unit ? `${/^\d+$/.test(unit) ? 'Unit ' + unit : unit}:\n\n${work}` : work;
}

/** The tax line's label: "Sales tax (7.45% on parts and labor)". */
export const taxLabel = (p) =>
  `Sales tax (${num(p && p.partsTax)}% on ${p && p.taxLabor ? 'parts and labor' : 'parts'})`;

/**
 * Money written into prose instead of billed as a line.
 *
 * The drafting prompt tells the model to turn every amount into a part or a charge, but a prompt
 * is a request, not a guarantee -- and this failure is invisible by design: "Replaced the filter,
 * $30 in oil" reads like a finished invoice and silently bills nothing for the oil.
 *
 * Only `$` and the word dollars count. A bare "150" is genuinely ambiguous next to hours, PO
 * numbers, mileage and unit numbers, and a check that cries wolf gets ignored -- which would
 * cost more than the few it catches.
 */
/**
 * Compare the invoice the AI drafted against the one a human signed off on.
 *
 * The team hand-checks every invoice during the pilot, which means every correction they make is
 * a free, labelled data point about where the AI is actually wrong. Without this they are all
 * thrown away, and the accuracy question gets answered after the pilot from memory -- "it seemed
 * mostly right" -- rather than from "labor hours were right 94% of the time, parts costs 61%".
 * That number decides what to fix next and what to tell a customer, so it is worth recording
 * while the invoices are still going out.
 *
 * Pure on purpose: no clock, no network, no DOM. Returns one row per field, including the fields
 * nobody changed -- a field that is right every time is as much a finding as one that is wrong,
 * and a denominator cannot be recovered later from corrections alone.
 *
 * `trivial` marks a change that only moved capitalisation, spacing or punctuation. Those are real
 * edits but they are not the AI misunderstanding the job, and counting them as errors would make
 * the accuracy number look worse than the product is.
 */
const FIELDS = [
  ['billTo', 'who to bill', 'text'],
  ['work', 'what was done', 'text'],
  ['laborHours', 'labor hours', 'number'],
  ['driveHours', 'drive hours', 'number'],
  ['date', 'job date', 'text'],
  ['po', 'PO number', 'text'],
  ['noPo', 'no PO on this job', 'bool'],
  ['unit', 'unit number', 'text'],
  ['vehicle', 'vehicle', 'text'],
  ['vin', 'VIN', 'text'],
  ['mileage', 'mileage', 'number'],
  ['roadCall', 'road call', 'bool'],
  ['afterHours', 'after-hours call-out', 'bool'],
  ['terms', 'payment terms', 'text'],
  ['note', 'note', 'text'],
];

const normText = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

/** Same words, ignoring case, spacing and punctuation. */
const loose = (v) => normText(v).toLowerCase().replace(/[.,;:!?'"()\-\/]/g, '');

function compareField(field, label, kind, a, b) {
  let ai;
  let human;
  if (kind === 'bool') { ai = !!a; human = !!b; }
  else if (kind === 'number') { ai = num(a); human = num(b); }
  else { ai = normText(a); human = normText(b); }

  const changed = ai !== human;
  return {
    field,
    label,
    ai,
    human,
    changed,
    trivial: changed && kind === 'text' && loose(a) === loose(b),
  };
}

/** Rows the mechanic or the AI left blank are not line items, here or in calc(). */
const realParts = (j) => (j.parts || []).filter((x) => normText(x.desc) || num(x.cost));
const realExtras = (j) => (j.extras || []).filter((x) => normText(x.desc) || num(x.amount));

export function compareDraft(aiJob, finalJob) {
  const ai = aiJob || {};
  const human = finalJob || {};
  const rows = FIELDS.map(([f, label, kind]) => compareField(f, label, kind, ai[f], human[f]));

  // Parts and extras are matched by position after blanks are dropped. Inserting a part in the
  // middle therefore reads as several changed rows rather than one insertion -- worth knowing
  // when reading the numbers, and not worth a matching heuristic that could be wrong quietly.
  const pairs = [
    ['parts', 'part', realParts, [['desc', 'description', 'text'], ['qty', 'quantity', 'number'],
      ['cost', 'cost', 'number'], ['customerSupplied', 'customer supplied', 'bool']]],
    ['extras', 'extra charge', realExtras, [['desc', 'description', 'text'],
      ['amount', 'amount', 'number']]],
  ];

  for (const [key, noun, pick, cols] of pairs) {
    const a = pick(ai);
    const h = pick(human);
    if (a.length !== h.length) {
      rows.push({
        field: `${key}.count`,
        label: `number of ${key === 'parts' ? 'parts' : 'extra charges'}`,
        ai: a.length, human: h.length, changed: true, trivial: false,
      });
    }
    for (let i = 0; i < Math.max(a.length, h.length); i += 1) {
      for (const [col, colLabel, kind] of cols) {
        rows.push(compareField(
          `${key}[${i}].${col}`, `${noun} ${i + 1} ${colLabel}`, kind,
          (a[i] || {})[col], (h[i] || {})[col],
        ));
      }
    }
  }

  return rows;
}

/** The headline numbers, so a row of corrections reads without a query. */
export function correctionSummary(rows) {
  const real = rows.filter((r) => r.changed && !r.trivial);
  return {
    fields: rows.length,
    changed: real.length,
    trivial: rows.filter((r) => r.trivial).length,
    clean: real.length === 0,
    corrected: real.map((r) => r.field),
  };
}

/**
 * How long a job has been waiting, and whether that is now a problem.
 *
 * Every mechanic who texts is told the invoice is coming "shortly", which is a promise with no
 * mechanism behind it: the job sits in the queue until somebody opens the app and notices. An
 * absolute timestamp does not help with that -- reading "Dec 6, 2:14 PM" and working out that it
 * is five hours old is exactly the arithmetic nobody does on a busy afternoon.
 *
 * Thresholds, not a gradient, because the question is what to do: under two hours is normal
 * working pace, over two hours wants attention, and over six hours means a mechanic has been
 * waiting most of a working day for something we told them was coming shortly.
 *
 * `now` is a parameter so this stays pure and testable -- core.js owns no clock.
 */
export const WAIT_WARN_MS = 2 * 60 * 60 * 1000;
export const WAIT_LATE_MS = 6 * 60 * 60 * 1000;

export function ageLabel(iso, now = Date.now()) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';

  const mins = Math.floor((now - at) / 60000);
  if (mins < 1) return 'just now';          // includes a clock skewed slightly into the future
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function waitLevel(iso, now = Date.now()) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';

  const ms = now - at;
  if (ms >= WAIT_LATE_MS) return 'late';
  if (ms >= WAIT_WARN_MS) return 'warn';
  return '';
}

export function pricesInProse(job) {
  const text = [job.work, job.note].map((v) => String(v || '')).join('\n');
  const found = [
    ...text.matchAll(/\$\s?\d[\d,]*(?:\.\d{1,2})?/g),
    ...text.matchAll(/\b\d[\d,]*(?:\.\d{1,2})?\s*(?:dollars?|bucks)\b/gi),
  ].map((m) => m[0].trim());
  return [...new Set(found)];
}

/**
 * Which required fields are empty, as stable keys rather than prose.
 *
 * Split out of `missingRequired` because one set of rules now has two audiences who need
 * different words for it. The review screen says "a PO number, or the no-PO box ticked", which
 * means nothing to a mechanic reading a text message; the auto-ask reply has to say "the PO
 * number, or reply NO PO". Keys let both be written from the same rules, so a field can never
 * end up required on screen and never asked for over text.
 *
 * `prosePrices` is the one key with no fixed label -- it names the actual prices it found.
 */
export function missingFields(job) {
  const keys = [];
  if (!String(job.billTo || '').trim()) keys.push('billTo');
  if (!String(job.work || '').trim()) keys.push('work');

  // "labor hours or a flat price" — a job quoted as one agreed figure has no hours behind it,
  // and demanding hours would block every invoice a mechanic bills that way.
  const flatCharge = (job.extras || []).some((x) => num(x.amount));
  if (!num(job.laborHours) && !flatCharge) keys.push('labor');

  if (!String(job.date || '').trim()) keys.push('date');

  // Fleet customers routinely will not pay an invoice without their PO on it, and an owner
  // operator often has none at all. So this blocks on silence, not on absence.
  if (!String(job.po || '').trim() && !job.noPo) keys.push('po');

  for (const part of (job.parts || [])) {
    // A customer-supplied part has no cost by definition, so it is not a missing one.
    if (part.customerSupplied) continue;
    if (String(part.desc || '').trim() && !num(part.cost)) {
      keys.push('partCost');
      break;
    }
  }

  // A price sitting in the work description is money nobody is charged for.
  if (pricesInProse(job).length) keys.push('prosePrices');

  return keys;
}

/**
 * The missing fields a mechanic could actually answer by text.
 *
 * `prosePrices` is deliberately absent, which is the whole reason this is a list and not just
 * "everything missing". That one fires when the mechanic DID say a price and our parser left it
 * in the description -- texting them about it asks them to fix our bug, and they would sensibly
 * send the same words back.
 *
 * Mirrors ASK_FOR in supabase/functions/_shared/required.js. The two runtimes cannot share a
 * module (see that file's header), so core.test.mjs checks they agree instead.
 */
const ASKABLE = ['billTo', 'work', 'labor', 'date', 'po', 'partCost'];

const ASK_FOR = {
  billTo: 'Who to bill',
  work: 'What you did',
  labor: 'Hours worked, or a flat price',
  date: 'What day you did it',
  po: 'PO number (or reply NO PO)',
  partCost: 'Cost of each part',
};

/** Parts a mechanic could price: described, not priced, not their customer's. */
export function partsNeedingCost(job) {
  return ((job && job.parts) || [])
    .filter((p) => !p.customerSupplied && String(p.desc || '').trim() && !num(p.cost))
    .map((p) => String(p.desc).trim());
}

/**
 * Strip a part description back to characters certainly inside GSM-7.
 *
 * Part names come out of the AI, so they can carry a curly quote or a degree sign nothing in our
 * code put there. One of those flips the message to UCS-2, cutting a segment from 160 characters
 * to 70 -- so an unsanitised name does not look odd, it triples what the text costs.
 */
const gsmSafe = (text) => String(text)
  .replace(/[^A-Za-z0-9 .,=/()&+:'?!-]/g, ' ')
  .replace(/[ ]+/g, ' ')
  .trim();

const andList = (items) => (items.length < 2
  ? (items[0] || '')
  : items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1]);

function partCostLabel(job) {
  const names = partsNeedingCost(job).map((d) => gsmSafe(d).slice(0, 28)).filter(Boolean);
  if (!names.length || names.length > 3) return ASK_FOR.partCost;
  const label = 'Cost of the ' + andList(names);
  return label.length > 95 ? ASK_FOR.partCost : label;
}

/**
 * The text a mechanic gets asked, or '' when there is nothing they could usefully answer.
 *
 * The app's copy of `askText` in supabase/functions/_shared/required.js, and the reason a copy
 * exists here is the editable box on the review screen: it has to show the admin what will be
 * sent the instant the screen opens, which a round trip to the function cannot do. core.test.mjs
 * asserts the two produce byte-identical strings over the whole drift matrix.
 */
export function askSmsText(job) {
  const ask = askableMissing(job || {});
  if (!ask.length) return '';

  const label = (key) => (key === 'partCost' ? partCostLabel(job || {}) : ASK_FOR[key]);

  const head = 'QuickTurn: almost got your invoice.';
  if (ask.length === 1) {
    return `${head} Still need: ${label(ask[0])}. Just text us back. Thanks, we appreciate it!`;
  }
  const list = ask.map((k, i) => `${i + 1}. ${label(k)}`).join('\n');
  return `${head} Still need:\n${list}\nJust text us back with these. Thanks, we appreciate it!`;
}

/**
 * What a message will really cost to send, so the box can say so before anyone presses the button.
 *
 * A carrier sends GSM-7 at 160 characters a segment, and anything outside it forces UCS-2 at 70.
 * Only printable ASCII and newline are counted as safe here. That is slightly pessimistic -- a
 * few accented characters are in GSM-7 too -- and pessimistic is the right direction: telling
 * someone a text costs two when it costs one annoys them, the reverse surprises them on a bill.
 *
 * Multipart messages lose characters to the header that joins them, which is why the long case
 * divides by 153 and 67 rather than 160 and 70.
 */
export function smsSegments(text) {
  const chars = [...String(text || '')];
  const unicode = chars.some((ch) => {
    const c = ch.codePointAt(0);
    return !(c === 10 || (c >= 32 && c <= 126));
  });
  const one = unicode ? 70 : 160;
  const many = unicode ? 67 : 153;
  if (!chars.length) return { chars: 0, segments: 0, unicode };
  return {
    chars: chars.length,
    segments: chars.length <= one ? 1 : Math.ceil(chars.length / many),
    unicode,
  };
}

/** The keys from `missingFields` that are worth a text, in asking order. */
export const askableMissing = (job) => missingFields(job).filter((k) => ASKABLE.includes(k));

const REVIEW_LABEL = {
  billTo: 'who to bill',
  work: 'what was done',
  labor: 'labor hours or a flat charge',
  date: 'job date',
  po: 'a PO number, or the no-PO box ticked',
  partCost: 'a cost for every part',
};

/**
 * Fields an invoice cannot be sent without, as plain-language labels for the review screen.
 *
 * Note what this is not: the AI's `questions` are things it would like confirmed. This is the
 * harder rule — a field that is empty. Strict tool use guarantees the model sends every key,
 * but it is allowed to send "" for ones it could not find, so emptiness is what matters here.
 */
export function missingRequired(job) {
  return missingFields(job).map((key) => (key === 'prosePrices'
    ? `${pricesInProse(job).join(' and ')} moved out of the description into a part or a charge`
    : REVIEW_LABEL[key]));
}

/**
 * What the mechanic's own profile is missing before their invoice can go to a customer.
 *
 * `missingRequired` checks the job; this checks the business sending it. The invoice omits
 * blank profile fields silently, so a half-filled profile produced a bill with a total on it
 * and no way to pay it or call about it — and nothing anywhere said so.
 *
 * Deliberately not everything: an address is nice, an owner's name is nice. These three are the
 * ones whose absence makes the invoice fail at its job.
 */
export function missingBusiness(profile) {
  const has = (v) => !!String(v || '').trim();
  const missing = [];

  // "New mechanic" is the placeholder a profile starts with, not a business.
  if (!has(profile.businessName) || profile.businessName === 'New mechanic') {
    missing.push("the mechanic's business name");
  }
  if (!has(profile.phone) && !has(profile.email)) {
    missing.push('a phone number or email so the customer can reach them');
  }

  // Separate from the line above, which is about the customer reaching the mechanic. This one
  // is where the QuickBooks CSV goes: a phone usually cannot open a CSV sent by text, and A2P
  // forbids links, so an inbox is the only route it has.
  if (!has(profile.email)) {
    missing.push('an email address for the CSV');
  }
  // How the customer pays is deliberately NOT required. Payments are not part of the MVP, so an
  // invoice that does not say how to pay is still a finished invoice -- the mechanic chases the
  // money the way they always have. It stays on the profile for anyone who wants it printed, and
  // the invoice omits the section when it is blank.

  // Only the labour rate. A mechanic may genuinely not charge for drive time, a road call,
  // supplies, markup or tax -- zero is a real answer for each of those. Zero labour is not:
  // it prices the main charge on almost every invoice at nothing.
  if (!num(profile.laborRate)) {
    missing.push('an hourly labor rate');
  }
  return missing;
}

/** QuickBooks-importable CSV, one row per invoice line. */
/**
 * The words that go out alongside the invoice image.
 *
 * In here rather than inline at the call site so it can be tested, which is the whole point: it
 * carried an em-dash for a while, and an em-dash is outside GSM-7. One character outside that set
 * encodes the entire message as UCS-2, which drops a segment from 160 characters to 70 -- so the
 * dash alone made every invoice QuickTurn texted cost two segments instead of one. Nothing could
 * catch that while the string lived inside a send function that needs a browser to run.
 *
 * Keep it ASCII. There is a test that fails if it stops being.
 */
/**
 * The TLDs the server's link detector knows about. Kept identical to LOOKS_LIKE_A_LINK in
 * draft-invoice/index.ts, and a test asserts they have not drifted apart -- if the server
 * learns a new one and this does not, a name ending in it sails straight through.
 */
export const LINK_TLDS = ['com', 'net', 'org', 'io', 'co', 'us', 'biz', 'info', 'app', 'dev', 'link', 'me'];

/**
 * A customer's name, made safe to put in a text message.
 *
 * The name comes out of the AI reading a mechanic's words, so nothing in our code chose it, and
 * two things can ride in on it.
 *
 * A link. QuickTurn's A2P registration says no links, and a customer called "Acme.com Trucking"
 * puts a domain in a carrier-visible message on every invoice billed to them. The ask path
 * already refuses a link outright, but refusing is not available here -- the invoice has to go
 * out -- so the domain is defused instead: the TLD is dropped and "Acme.com Trucking" reads as
 * "Acme Trucking", which is still the name the mechanic recognises.
 *
 * A character outside GSM-7. One curly apostrophe drops the segment from 160 characters to 70
 * and doubles what every invoice to that customer costs.
 *
 * Capped as well, because the rest of the message has to fit alongside it, and a plain cut
 * rather than an ellipsis -- the single-character one is itself outside GSM-7.
 */
export function smsSafeName(name, max = 40) {
  const stripped = String(name || '')
    // Keep the letters rather than losing them. Stripping first would turn Jose into "Jos" and
    // Bob's into "Bob s" -- a mangled name on the mechanic's own notification, when the accent
    // and the curly quote both have perfectly good GSM-7 equivalents.
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '')
    .replace(/[‐-―]/g, '-')
    .replace(/https?:\/\//gi, ' ')
    .replace(/\bwww\./gi, ' ')
    // The dot and the TLD go; the readable part of the name stays.
    .replace(new RegExp(`\\b([a-z0-9][a-z0-9-]*)\\.(?:${LINK_TLDS.join('|')})\\b`, 'gi'), '$1');
  const safe = gsmSafe(stripped);
  return safe.length > max ? safe.slice(0, max).trim() : safe;
}

export const invoiceSmsText = (profile, invoice) => `Invoice #${invoice.number} for `
  + `${smsSafeName(invoice.job.billTo)} - ${money(calc(profile, invoice.job).total)}.`
  + ' Forward this image to your customer. Thank you!';

export function csvFor(invoices, profileFor) {
  const head = ['InvoiceNo', 'Customer', 'InvoiceDate', 'DueDate', 'Terms', 'Memo',
    'Item(Product/Service)', 'ItemDescription', 'ItemQuantity', 'ItemRate', 'ItemAmount',
    'Taxable', 'TaxRate'];
  const quote = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
  const toUS = (d) => {
    if (!d) return '';
    const bits = String(d).split('-');
    return bits.length === 3 ? bits[1] + '/' + bits[2] + '/' + bits[0] : String(d);
  };
  const rows = [head.join(',')];

  for (const inv of invoices) {
    const p = profileFor(inv);
    const j = inv.job;
    const memo = [j.po && 'PO ' + j.po, j.unit && 'Unit ' + j.unit, j.vin && 'VIN ' + j.vin,
      j.mileage && j.mileage + ' mi'].filter(Boolean).join(' | ');
    const { lines, tax } = calc(p, j);
    const terms = termsOf(p, j);
    const row = (kind, desc, qty, rate, amount, taxable) => rows.push(
      [inv.number, j.billTo, toUS(j.date), toUS(dueDateOf(j.date, terms)), terms,
        memo, kind, desc, qty, rate.toFixed(2), amount.toFixed(2),
        taxable ? 'Y' : 'N', taxable ? num(p.partsTax) + '%' : ''].map(quote).join(','),
    );

    for (const l of lines) row(l.kind, l.desc, l.qty, l.rate, l.amount, l.taxable);

    // Sales tax as its own line, because otherwise it is in the invoice and not in the books.
    //
    // This file used to emit the lines and stop, so the CSV added up to the pre-tax subtotal
    // while the texted image showed subtotal plus tax. On an ordinary job -- two hours and a
    // $210 alternator -- the image said $531.53 and the CSV said $512.50. The mechanic's books
    // then understated that invoice by $19.03 and recorded no tax owed at all, silently, on
    // every invoice with a taxable part on it.
    //
    // Why a plain line item rather than a tax column: QuickBooks Online US has no tax field in
    // its invoice import, and if the mechanic has sales tax switched on in QuickBooks it refuses
    // to import invoices at all. A line item is the only route that carries the money, and it is
    // what the commercial QuickBooks integrations do for the same reason. The consequence, which
    // the mechanic has to be told: QuickBooks will not file this tax for them, so the Utah
    // return comes off this line and not off the Sales Tax Center.
    if (tax) row('Sales Tax', taxLabel(p), 1, tax, tax, false);
  }
  return rows.join('\r\n');
}

/**
 * Fill in a missing price on a line that already exists, and change nothing else.
 *
 * This is the whole answer to a question we texted. When QuickTurn asks "Cost of the hose
 * clamps" and the mechanic replies "Bill koby and the hose clamps were 34$ each", the model
 * hands back a draft whose parts array carries the 34. The job already HAS a clamps line, and
 * `applyDraft` used to adopt the draft's array only when the job had no parts at all -- so the
 * array was thrown away whole and the 34 with it. The mechanic answered and the invoice still
 * said the cost was missing, which is the one outcome that teaches them to stop replying.
 *
 * Matched on the description, because a reply can mention several lines and only price one.
 * The last-resort pairing is deliberately narrow: exactly one line waiting for a price and
 * exactly one price offered. The text we sent named the part, so a single number coming back
 * is about that part even when the model rewords it ("clamps" for "hose clamps"). Past one of
 * each, any pairing is a guess, and a price on the wrong line is worse than no price at all --
 * a missing price stops the invoice, a wrong one gets sent to a customer.
 *
 * A figure the mechanic typed is never touched. That is the same rule as the rest of the merge.
 */
function fillCosts(have, offered, key) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const priced = (offered || []).filter((d) => num(d[key]));
  const waiting = have.filter((p) => !num(p[key]));
  const lone = waiting.length === 1 && priced.length === 1 ? priced[0] : null;

  return have.map((p) => {
    if (num(p[key])) return p;
    const named = priced.find((d) => norm(d.desc) && norm(d.desc) === norm(p.desc));
    const match = named || lone;
    return match ? { ...p, [key]: num(match[key]) } : p;
  });
}

/**
 * Map one AI draft onto a job, keeping every value the mechanic already typed.
 *
 * The draft wins only where the job is blank. A mechanic who corrected the labor hours and then
 * re-ran the draft must not have that correction overwritten — the whole value of the review
 * step is that their edits are final.
 *
 * Returns the questions the model raised so the UI can show them. The old page dropped these
 * into a toast that vanished in four seconds, which is why mechanics never saw them.
 */
export function applyDraft(job, draft) {
  const next = { ...job };
  const text = ['billTo', 'billContact', 'billAddress', 'po', 'unit', 'vehicle', 'vin',
    'mileage', 'work', 'note', 'date', 'terms'];
  for (const key of text) {
    const value = String((draft && draft[key]) || '').trim();
    if (value && !String(next[key] || '').trim()) next[key] = value;
  }
  for (const key of ['laborHours', 'driveHours']) {
    if (num(draft && draft[key]) && !num(next[key])) next[key] = num(draft[key]);
  }
  if (draft && draft.roadCall) next.roadCall = true;
  if (draft && draft.afterHours) next.afterHours = true;
  // Only the AI saying there is genuinely no PO satisfies this -- never silence. See the noPo
  // field's own doc in the AI schema (draft-invoice/index.ts) for why.
  if (draft && draft.noPo) next.noPo = true;

  if (draft && Array.isArray(draft.parts)) {
    if (!(next.parts || []).length) {
      next.parts = draft.parts
        .filter((p) => String(p.desc || '').trim() || num(p.cost))
        .map((p) => ({
          desc: String(p.desc || '').trim(),
          qty: num(p.qty) || 1,
          cost: num(p.cost),
          customerSupplied: !!p.customerSupplied,
        }));
    } else {
      next.parts = fillCosts(next.parts, draft.parts, 'cost');
    }
  }
  if (draft && Array.isArray(draft.extras)) {
    if (!(next.extras || []).length) {
      next.extras = draft.extras
        .filter((x) => String(x.desc || '').trim() || num(x.amount))
        .map((x) => ({ desc: String(x.desc || '').trim(), amount: num(x.amount) }));
    } else {
      next.extras = fillCosts(next.extras, draft.extras, 'amount');
    }
  }

  const questions = (draft && Array.isArray(draft.questions) ? draft.questions : [])
    .map((q) => String(q || '').trim())
    .filter(Boolean);

  return { job: next, questions };
}

// Matching a drafted customer name to the mechanic's QuickBooks customers lives in names.js, so
// the draft-invoice function (Autopilot) can import just that, and the app keeps importing it
// from here.
export { normName, nameSimilarity, matchCustomer } from './names.js';
