// Matching a drafted customer name to the mechanic's QuickBooks customers.
//
// Its own file, with no imports, because two places use it: the app (through core.js) and the
// draft-invoice function's Autopilot, which can then load this alone.
//
// The draft writes the customer the way it heard or read it: "Bright Landscaping" for a customer
// whose books say "Bryt Landscaping". Their QuickBooks customer list is the spelling that counts,
// both on the invoice and so the QuickBooks sync finds the customer instead of adding a near-twin.

const NAME_SUFFIX = /\b(l\.?l\.?c|inc|incorporated|co|corp|corporation|company|ltd|limited|pllc|llp)\b\.?/g;

/** A name reduced to what identifies it: lower case, no punctuation, no "LLC"/"Inc"/"Co". */
export function normName(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').replace(NAME_SUFFIX, ' ').replace(/\s+/g, ' ').trim();
}

// Sørensen–Dice similarity of letter pairs, 0..1. Forgiving of a dropped or swapped letter
// ("Bryt"/"Bright"), unlike exact matching, and cheap for a few thousand customers.
function pairs(s) {
  const t = s.replace(/ /g, '');
  const out = new Map();
  for (let i = 0; i < t.length - 1; i++) { const p = t.slice(i, i + 2); out.set(p, (out.get(p) || 0) + 1); }
  return out;
}
export function nameSimilarity(a, b) {
  const x = normName(a), y = normName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = pairs(x), B = pairs(y);
  let both = 0, total = 0;
  for (const [, n] of A) total += n;
  for (const [, n] of B) total += n;
  for (const [p, n] of A) both += Math.min(n, B.get(p) || 0);
  return total ? (2 * both) / total : 0;
}

/**
 * How a name stands against a customer list ([{ name, ... }]).
 *   exact   -- the same customer (case, punctuation and LLC/Inc aside); `customer` is it
 *   close   -- one customer is clearly the one meant (score >= 0.8, and clear of the runner-up)
 *   suggest -- maybe one of these (score >= 0.55), for a person to pick
 *   new     -- nobody like it: QuickBooks will get a new customer
 */
export function matchCustomer(name, customers) {
  const list = Array.isArray(customers) ? customers : [];
  if (!normName(name) || !list.length) return { kind: 'none', options: [] };
  const key = normName(name);
  const exact = list.filter((c) => normName(c.name) === key);
  if (exact.length) return { kind: 'exact', customer: exact[0], options: exact };
  const scored = list.map((c) => ({ c, s: nameSimilarity(name, c.name) }))
    .filter((x) => x.s >= 0.55).sort((a, b) => b.s - a.s);
  if (!scored.length) return { kind: 'new', options: [] };
  const [best, next] = scored;
  if (best.s >= 0.8 && (!next || best.s - next.s >= 0.08)) {
    return { kind: 'close', customer: best.c, score: best.s, options: scored.slice(0, 3).map((x) => x.c) };
  }
  return { kind: 'suggest', options: scored.slice(0, 3).map((x) => x.c) };
}
