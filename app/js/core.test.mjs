/**
 * Tests for the invoice math. Run with: node --test app/js/
 *
 * These are the first automated checks on QuickTurn's money math. Each case is a job a mechanic
 * could actually have, with the expected total worked out by hand in the comment, so a failure
 * tells you which billing rule broke rather than just which number moved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

import {
  applyDraft, blankJob, blankProfile, calc, cents, csvFor, missingBusiness, missingRequired,
  money, normPhone, num, pricesInProse, smsPhonesOf, today,
  compareDraft, correctionSummary,
  ageLabel, waitLevel, WAIT_WARN_MS, WAIT_LATE_MS,
  readSettings, blankSettings, alertNumbers, missingFields, invoiceSmsText,
  askableMissing, askSmsText, smsSegments, smsSafeName, LINK_TLDS, phoneClashes,
  termsOf, dueDays, dueDateOf, taxLabel, workWriteUp,
} from './core.js';

// The Edge Functions' own copy of the missing-field rules. Imported here purely so the two can
// be checked against each other -- see the header of required.js for why a copy exists.
import {
  missingFields as serverMissingFields,
  pricesInProse as serverPricesInProse,
  askText, askable,
} from '../../supabase/functions/_shared/required.js';

/** The default rates a new mechanic starts with. */
const RATES = blankProfile('p1');

const job = (overrides) => ({ ...blankJob('2026-11-19'), ...overrides });

test('num() turns anything a form yields into a number', () => {
  assert.equal(num('2.5'), 2.5);
  assert.equal(num(''), 0);
  assert.equal(num('about three'), 0);
  assert.equal(num(null), 0);
  assert.equal(num(undefined), 0);
  assert.equal(num('$125'), 0, 'a dollar sign is not a number — the field should hold digits');
  assert.equal(num('125.75'), 125.75);
});

test('cents() rounds half away from zero, including on credits', () => {
  assert.equal(cents(55.4625), 55.46);
  assert.equal(cents(55.465), 55.47);
  assert.equal(cents(-0.005), -0.01, 'Math.round would give -0, flipping a credit to zero');
  assert.equal(cents(279.99000000000004), 279.99);
});

test('money() formats with thousands separators and a leading minus', () => {
  assert.equal(money(1468.26), '$1,468.26');
  assert.equal(money(0), '$0.00');
  assert.equal(money(-12), '-$12.00');
  assert.equal(money(1000000), '$1,000,000.00');
  assert.equal(money(999.5), '$999.50');
});

test('labor bills hours times the rate', () => {
  // 2.5 hr x $125 = $312.50, nothing taxable.
  const t = calc(RATES, job({ laborHours: 2.5 }));
  assert.equal(t.subtotal, 312.5);
  assert.equal(t.tax, 0);
  assert.equal(t.total, 312.5);
  assert.equal(t.lines.length, 1);
  assert.equal(t.lines[0].tag, 'LABOR');
  assert.equal(t.lines[0].taxable, false);
});

test('a full road-call job prices correctly end to end', () => {
  //  labor  3.0 hr x $125        =  375.00
  //  drive  1.5 hr x  $90        =  135.00
  //  road call                    =  150.00
  //  part   1 x ($612.00 + 25%)  =  765.00   (taxable)
  //  subtotal                     = 1425.00
  //  tax    $765.00 x 7.25%       =   55.46   (55.4625 rounded)
  //  total                        = 1480.46
  const t = calc(RATES, job({
    laborHours: 3, driveHours: 1.5, roadCall: true,
    parts: [{ desc: 'Starter, remanufactured', qty: 1, cost: 612 }],
  }));
  assert.equal(t.subtotal, 1425);
  assert.equal(t.partsTotal, 765);
  assert.equal(t.tax, 55.46);
  assert.equal(t.total, 1480.46);
  assert.deepEqual(t.lines.map((l) => l.tag), ['LABOR', 'DRIVE', 'CALL', 'PARTS']);
});

test('parts markup is applied per unit, then multiplied by quantity', () => {
  // A parts counter quotes $19.99 + 25% = $24.9875, written as $24.99 each. Three of them is
  // $74.97. Marking up the extended cost instead would give $74.96 — a cent the mechanic loses.
  const t = calc(RATES, job({ parts: [{ desc: 'Air filter', qty: 3, cost: 19.99 }] }));
  assert.equal(t.lines[0].rate, 24.99);
  assert.equal(t.lines[0].amount, 74.97);
  assert.equal(t.partsTotal, 74.97);
});

test('tax applies to parts only, never to labor or drive time', () => {
  //  labor 1 hr x $125 = 125.00 (untaxed)
  //  part  1 x ($100 + 25%) = 125.00 (taxed)
  //  tax   $125 x 7.25% = 9.0625 -> 9.06
  const t = calc(RATES, job({ laborHours: 1, parts: [{ desc: 'Sensor', qty: 1, cost: 100 }] }));
  assert.equal(t.subtotal, 250);
  assert.equal(t.tax, 9.06, 'tax base is the $125 part, not the $250 subtotal');
  assert.equal(t.total, 259.06);
});

test('a fractional rate does not leave float dust in the total', () => {
  // 93.33 x 3 is 279.99000000000004 in binary floating point. The stored total must be 279.99.
  const t = calc({ ...RATES, laborRate: 93.33 }, job({ laborHours: 3 }));
  assert.equal(t.subtotal, 279.99);
  assert.equal(t.total, 279.99);
  assert.equal(String(t.total), '279.99', 'the total is written to the database as-is');
});

test('blank rows the AI or the mechanic left behind are not line items', () => {
  const t = calc(RATES, job({
    laborHours: 1,
    parts: [{ desc: '', qty: 1, cost: 0 }, { desc: 'Belt', qty: 1, cost: 40 }],
    extras: [{ desc: '', amount: 0 }],
  }));
  assert.equal(t.lines.length, 2, 'one labor line and one real part');
  assert.deepEqual(t.lines.map((l) => l.desc), ['Labor', 'Belt']);
});

test('a part with no description still bills if it has a cost', () => {
  const t = calc(RATES, job({ parts: [{ desc: '', qty: 1, cost: 40 }] }));
  assert.equal(t.lines.length, 1);
  assert.equal(t.lines[0].desc, 'Part');
  assert.equal(t.lines[0].amount, 50);
});

test('a customer-supplied part is listed but not billed', () => {
  // Before this, a customer who bought their own starter was billed for it anyway -- an error
  // that costs a relationship rather than a few dollars.
  const t = calc(RATES, job({
    laborHours: 2,
    parts: [{ desc: 'Starter, remanufactured', qty: 1, cost: 0, customerSupplied: true }],
  }));

  const starter = t.lines.find((l) => l.tag === 'PARTS');
  assert.equal(starter.desc, 'Starter, remanufactured \u2014 customer supplied',
    'it stays on the invoice so the work is recorded');
  assert.equal(starter.amount, 0);
  assert.equal(starter.rate, 0, 'no markup on a part the mechanic never bought');
  assert.equal(starter.taxable, false, 'and nothing to tax, since it was not resold');

  assert.equal(t.partsTotal, 0);
  assert.equal(t.tax, 0);
  assert.equal(t.total, 250, 'the labor, and only the labor');
});

test('one job can mix supplied and purchased parts', () => {
  // The common real case: the customer brought the big part, the mechanic supplied the rest.
  const t = calc(RATES, job({
    laborHours: 1,
    parts: [
      { desc: 'Starter', qty: 1, cost: 0, customerSupplied: true },
      { desc: 'Gasket', qty: 1, cost: 20 },
    ],
  }));

  assert.deepEqual(t.lines.map((l) => l.amount), [125, 0, 25]);
  assert.equal(t.partsTotal, 25, 'only the part he actually bought');
  assert.equal(t.tax, 1.81, '25.00 at 7.25%');
  assert.equal(t.total, 151.81);
});

test('a customer-supplied part does not count as a missing cost', () => {
  // It has no cost by definition. Treating that as an omission would block every invoice with
  // one on it -- and "who paid" is deliberately not a required answer.
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Fitted the starter', laborHours: 2, po: 'PO-88',
    parts: [{ desc: 'Starter', qty: 1, cost: 0, customerSupplied: true }],
  })), []);

  // A part the mechanic bought still needs its cost.
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Fitted the starter', laborHours: 2, po: 'PO-88',
    parts: [{ desc: 'Starter', qty: 1, cost: 0 }],
  })), ['a cost for every part']);
});

test('a customer-supplied part reaches the CSV at zero', () => {
  const csv = csvFor([{
    number: 1001,
    job: job({
      billTo: 'Mountain Freight', work: 'Fitted the starter', laborHours: 1,
      parts: [{ desc: 'Starter', qty: 1, cost: 0, customerSupplied: true }],
    }),
  }], () => RATES);

  const row = csv.split('\r\n').find((r) => r.includes('customer supplied'));
  assert.ok(row, 'the line is in the books too, not only on the invoice');
  assert.ok(row.includes('"0.00"'));
  assert.ok(row.includes('"N"'), 'not taxable');
});

test('compareDraft reports every field, not only the changed ones', () => {
  // The denominator matters as much as the corrections: "parts costs were right 61% of the time"
  // cannot be recovered later from a list of mistakes alone.
  const rows = compareDraft(job({ billTo: 'Acme' }), job({ billTo: 'Acme' }));

  assert.ok(rows.length >= 13, 'every tracked field is present');
  assert.ok(rows.every((r) => !r.changed), 'an untouched draft has no corrections');
  assert.ok(rows.some((r) => r.field === 'billTo'));
  assert.ok(rows.some((r) => r.field === 'laborHours'));
});

test('compareDraft does not count a capitalisation fix as an error', () => {
  // A checker tidying "mountain freight" to "Mountain Freight" is not the AI misunderstanding the
  // job. Counting it would make the accuracy number worse than the product is.
  const rows = compareDraft(job({ billTo: 'mountain  freight' }), job({ billTo: 'Mountain Freight' }));
  const billTo = rows.find((r) => r.field === 'billTo');

  assert.equal(billTo.changed, true, 'the edit is still recorded');
  assert.equal(billTo.trivial, true, 'but not as a misunderstanding');
  assert.deepEqual(correctionSummary(rows).corrected, [], 'and it is out of the headline count');
});

test('compareDraft compares hours and costs as numbers, not text', () => {
  // "2" and "2.0" are the same number of hours. A string compare would invent a correction.
  const same = compareDraft(job({ laborHours: 2 }), job({ laborHours: '2.0' }));
  assert.equal(same.find((r) => r.field === 'laborHours').changed, false);

  const real = compareDraft(job({ laborHours: 2 }), job({ laborHours: 2.5 }));
  assert.equal(real.find((r) => r.field === 'laborHours').changed, true);
});

test('compareDraft catches a corrected part cost, which is the money', () => {
  const rows = compareDraft(
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }] }),
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 195 }] }),
  );

  const cost = rows.find((r) => r.field === 'parts[0].cost');
  assert.equal(cost.ai, 180);
  assert.equal(cost.human, 195);
  assert.equal(cost.changed, true);
  assert.equal(cost.trivial, false, 'a wrong number is never trivial');
  assert.deepEqual(correctionSummary(rows).corrected, ['parts[0].cost']);
});

test('compareDraft records a part the AI missed entirely', () => {
  // The failure that matters most: a part mentioned in the memo that never reached the invoice.
  const rows = compareDraft(
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }] }),
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }, { desc: 'Gasket', qty: 2, cost: 20 }] }),
  );

  const count = rows.find((r) => r.field === 'parts.count');
  assert.equal(count.ai, 1);
  assert.equal(count.human, 2);

  const added = rows.find((r) => r.field === 'parts[1].desc');
  assert.equal(added.ai, '', 'the AI had nothing there');
  assert.equal(added.human, 'Gasket');
  assert.equal(added.changed, true);
});

test('compareDraft ignores the blank part rows the UI leaves behind', () => {
  // An empty row is not a line item in calc(), so it is not a correction here either.
  const rows = compareDraft(
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }] }),
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }, { desc: '', qty: 1, cost: '' }] }),
  );

  assert.equal(rows.some((r) => r.field === 'parts.count'), false);
  assert.ok(rows.every((r) => !r.changed), 'nothing actually changed about this job');
});

test('compareDraft notices a part reclassified as customer supplied', () => {
  const rows = compareDraft(
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180 }] }),
    job({ parts: [{ desc: 'Starter', qty: 1, cost: 180, customerSupplied: true }] }),
  );

  const flag = rows.find((r) => r.field === 'parts[0].customerSupplied');
  assert.equal(flag.ai, false);
  assert.equal(flag.human, true);
  assert.equal(flag.changed, true);
});

test('correctionSummary separates real corrections from tidying', () => {
  const rows = compareDraft(
    job({ billTo: 'acme freight', laborHours: 2, work: 'replaced starter' }),
    job({ billTo: 'Acme Freight', laborHours: 3, work: 'Replaced starter.' }),
  );
  const sum = correctionSummary(rows);

  assert.equal(sum.changed, 1, 'only the hours were actually wrong');
  assert.equal(sum.trivial, 2, 'the name and the sentence were tidied');
  assert.equal(sum.clean, false);
  assert.deepEqual(sum.corrected, ['laborHours']);
  assert.equal(sum.fields, rows.length, 'the denominator is the whole field list');
});

test('correctionSummary calls an untouched draft clean', () => {
  const sum = correctionSummary(compareDraft(job({ billTo: 'Acme' }), job({ billTo: 'Acme' })));
  assert.equal(sum.clean, true);
  assert.equal(sum.changed, 0);
});

test('compareDraft survives a missing or empty draft', () => {
  // A hand-typed invoice has no AI draft. This should measure as "the AI supplied nothing",
  // not throw inside a send that has already gone out.
  assert.doesNotThrow(() => compareDraft(null, job({ billTo: 'Acme' })));
  const rows = compareDraft(null, job({ billTo: 'Acme' }));
  assert.equal(rows.find((r) => r.field === 'billTo').changed, true);
});

const AT = Date.parse('2026-12-06T14:00:00Z');
const ago = (ms) => new Date(AT - ms).toISOString();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('ageLabel counts in the unit a person would use', () => {
  assert.equal(ageLabel(ago(0), AT), 'just now');
  assert.equal(ageLabel(ago(30 * 1000), AT), 'just now');
  assert.equal(ageLabel(ago(5 * MIN), AT), '5m ago');
  assert.equal(ageLabel(ago(59 * MIN), AT), '59m ago');
  assert.equal(ageLabel(ago(HOUR), AT), '1h ago');
  assert.equal(ageLabel(ago(23 * HOUR), AT), '23h ago');
  assert.equal(ageLabel(ago(24 * HOUR), AT), '1d ago');
  assert.equal(ageLabel(ago(3 * 24 * HOUR), AT), '3d ago');
});

test('ageLabel does not report a negative age', () => {
  // Phones and servers disagree about the time by a few seconds routinely. "in -1m" would look
  // like a bug to whoever is working the queue.
  assert.equal(ageLabel(new Date(AT + 30 * 1000).toISOString(), AT), 'just now');
});

test('ageLabel and waitLevel survive a missing timestamp', () => {
  // Never worth throwing inside the queue render over a row with a bad date.
  assert.equal(ageLabel(undefined, AT), '');
  assert.equal(ageLabel('not a date', AT), '');
  assert.equal(waitLevel(undefined, AT), '');
});

test('waitLevel escalates at two hours and again at six', () => {
  assert.equal(waitLevel(ago(0), AT), '');
  assert.equal(waitLevel(ago(WAIT_WARN_MS - MIN), AT), '', 'just under two hours is normal pace');
  assert.equal(waitLevel(ago(WAIT_WARN_MS), AT), 'warn', 'the boundary counts as reached');
  assert.equal(waitLevel(ago(5 * HOUR), AT), 'warn');
  assert.equal(waitLevel(ago(WAIT_LATE_MS), AT), 'late');
  assert.equal(waitLevel(ago(2 * 24 * HOUR), AT), 'late', 'and stays late, not something worse');
});

test('shop supplies bill only when the profile charges them', () => {
  const noFee = calc(RATES, job({ laborHours: 1, includeSupplies: true }));
  assert.equal(noFee.lines.length, 1, 'default profile has a $0 supplies fee, so no line');

  const withFee = calc({ ...RATES, shopSupplies: 15 }, job({ laborHours: 1 }));
  assert.deepEqual(withFee.lines.map((l) => l.tag), ['LABOR', 'SUPPLY']);
  assert.equal(withFee.tax, 0, 'supplies are a service charge, not taxed');

  const optedOut = calc({ ...RATES, shopSupplies: 15 }, job({ laborHours: 1, includeSupplies: false }));
  assert.equal(optedOut.lines.length, 1);
});

test('an empty job prices to zero rather than throwing', () => {
  const t = calc(RATES, blankJob('2026-11-19'));
  assert.deepEqual(t, { lines: [], subtotal: 0, tax: 0, total: 0, partsTotal: 0 });
});

test("today() uses the mechanic's timezone, not UTC", () => {
  // 2026-11-20T05:30:00Z is 10:30pm on the 19th in Mountain Time. A mechanic writing up the
  // day's work after dinner must get the 19th. toISOString().slice(0,10) gives the 20th.
  const at = Date.parse('2026-11-20T05:30:00Z');
  assert.equal(today('America/Denver', at), '2026-11-19');
  assert.equal(new Date(at).toISOString().slice(0, 10), '2026-11-20', 'what the old page did');

  // Mid-afternoon is unambiguous in either scheme.
  assert.equal(today('America/Denver', Date.parse('2026-11-20T21:00:00Z')), '2026-11-20');
});

test('normPhone() produces the E.164 form Twilio sends', () => {
  assert.equal(normPhone('3035551234'), '+13035551234');
  assert.equal(normPhone('(303) 555-1234'), '+13035551234');
  assert.equal(normPhone('303-555-1234'), '+13035551234');
  assert.equal(normPhone('13035551234'), '+13035551234');
  assert.equal(normPhone('+1 303 555 1234'), '+13035551234');
  assert.equal(normPhone(''), '', 'a blank field must not become "+"');
  assert.equal(normPhone(null), '');
});

test('smsPhonesOf() collects every number a mechanic may text from', () => {
  const p = {
    ...blankProfile('p1'),
    phone: '(303) 555-1234',
    textFrom: '303-555-9999',
    textFrom2: '(832) 609-2284',
    textFrom3: '',
  };

  assert.deepEqual(smsPhonesOf(p), ['+13035559999', '+18326092284', '+13035551234'],
    'their cell, the helper, then the business line as a fallback');

  // The same number typed two ways is one number, not two chances to match.
  assert.deepEqual(smsPhonesOf({ ...blankProfile('p1'), textFrom: '303-555-1234', phone: '(303) 555-1234' }),
    ['+13035551234']);

  assert.deepEqual(smsPhonesOf(blankProfile('p1')), [], 'a new profile matches nothing yet');
});

test('pricesInProse() finds money left in the description', () => {
  // The failure this exists for: it reads like a finished invoice and bills nothing for the oil.
  assert.deepEqual(pricesInProse({ work: 'Replaced the filter, $30 in oil' }), ['$30']);
  assert.deepEqual(pricesInProse({ work: 'Oil was 30 dollars, filter 12 bucks' }),
    ['30 dollars', '12 bucks']);
  assert.deepEqual(pricesInProse({ work: 'Parts came to $1,284.50' }), ['$1,284.50']);
  assert.deepEqual(pricesInProse({ work: 'Topped up', note: 'Belt is worn, about $90 to replace' }),
    ['$90'], 'a recommendation carries a price too');

  // The same amount twice is one problem, not two.
  assert.deepEqual(pricesInProse({ work: '$30 of oil, so $30 on the invoice' }), ['$30']);
});

test('pricesInProse() leaves the numbers an invoice is full of alone', () => {
  // A check that cries wolf gets ignored, which costs more than the few it would catch. Hours,
  // PO numbers, mileage, units and VINs are all bare numbers in the same sentences.
  assert.deepEqual(pricesInProse({
    work: 'Unit 214, 3.5 hours on the actuator, PO 5531, 412000 miles, VIN 1FUJGLDR8CSBG1234',
  }), []);
  assert.deepEqual(pricesInProse({ work: '', note: '' }), []);
  assert.deepEqual(pricesInProse({}), []);
});

test('a price left in the description blocks sending', () => {
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Replaced starter, $30 in oil', laborHours: 2, po: 'PO-88',
  })), ['$30 moved out of the description into a part or a charge']);

  // Billed properly, the same job is fine -- the oil is a part, the description is prose.
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Replaced starter and topped up the oil', laborHours: 2,
    po: 'PO-88', parts: [{ desc: 'Oil, 1 gal', qty: 1, cost: 30 }],
  })), []);
});

test('missingRequired() names what blocks sending, in plain language', () => {
  assert.deepEqual(missingRequired(blankJob('2026-11-19')),
    ['who to bill', 'what was done', 'labor hours or a flat charge',
      'a PO number, or the no-PO box ticked']);

  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Replaced starter', laborHours: 2, po: 'PO-88',
  })), []);

  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Replaced starter', laborHours: 2, po: 'PO-88',
    parts: [{ desc: 'Starter', qty: 1, cost: 0 }],
  })), ['a cost for every part']);

  assert.deepEqual(missingRequired(job({
    billTo: '   ', work: 'Replaced starter', laborHours: 2, po: 'PO-88',
  })), ['who to bill'], 'whitespace is not a customer name');
});

test('the PO blocks on silence, not on absence', () => {
  // The spec lists PO as required; MVP 3 allows "don't know" for it. Both hold if what is
  // required is an answer rather than a number — a fleet will not pay without their PO, and an
  // owner-operator often has none at all.
  const job88 = { billTo: 'Mountain Freight', work: 'Replaced starter', laborHours: 2 };

  assert.deepEqual(missingRequired(job({ ...job88 })),
    ['a PO number, or the no-PO box ticked'], 'nobody has said either way');

  assert.deepEqual(missingRequired(job({ ...job88, po: 'PO-5531' })), []);
  assert.deepEqual(missingRequired(job({ ...job88, noPo: true })), [],
    'the mechanic saying there is none is an answer');
});

test('a flat-priced job with no hours is complete', () => {
  // The spec says "labor hours OR a flat price". Demanding hours would block every invoice a
  // mechanic bills as one agreed figure.
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Mobile PM service', laborHours: '', noPo: true,
    extras: [{ desc: 'Agreed flat rate', amount: 450 }],
  })), []);

  // An empty extras row is not a flat price.
  assert.deepEqual(missingRequired(job({
    billTo: 'Mountain Freight', work: 'Mobile PM service', laborHours: '', noPo: true,
    extras: [{ desc: '', amount: '' }],
  })), ['labor hours or a flat charge']);
});

test("applyDraft() fills blanks but never overwrites the mechanic's own edits", () => {
  const edited = job({ billTo: 'Mountain Freight', laborHours: 4 });
  const { job: next } = applyDraft(edited, {
    billTo: 'MTN FREIGHT LLC', laborHours: 2, work: 'Replaced starter', driveHours: 1.5,
  });
  assert.equal(next.billTo, 'Mountain Freight', 'a corrected customer name is final');
  assert.equal(next.laborHours, 4, 'corrected hours are final');
  assert.equal(next.work, 'Replaced starter', 'a blank field takes the draft');
  assert.equal(next.driveHours, 1.5);
});

test('applyDraft() leaves an existing parts list alone', () => {
  const edited = job({ parts: [{ desc: 'Starter', qty: 1, cost: 612 }] });
  const { job: next } = applyDraft(edited, { parts: [{ desc: 'Alternator', qty: 1, cost: 400 }] });
  assert.deepEqual(next.parts, [{ desc: 'Starter', qty: 1, cost: 612 }],
    'untouched, so it keeps exactly the shape it had');
});

test('applyDraft() takes a price the mechanic texted back for a line that already exists', () => {
  // Live on Dec 12. QuickTurn asked for who to bill and the cost of the hose clamps; the
  // mechanic answered both in one text; the invoice took the name and still said the cost was
  // missing. The parts array was adopted only when the job had no parts, so the whole array --
  // and the price in it -- was dropped. A mechanic who answers and gets asked again stops
  // answering, which costs far more than the field did.
  const asked = job({
    billTo: '', work: 'Replaced radiator hose', laborHours: 2, date: '2026-12-12', po: '4417',
    parts: [{ desc: 'hose clamps', qty: 2, cost: 0 }],
  });
  const { job: filled } = applyDraft(asked, {
    billTo: 'Koby', parts: [{ desc: 'hose clamps', qty: 2, cost: 34 }],
  });
  assert.equal(filled.parts[0].cost, 34, 'the answer must land on the line it answers');
  assert.equal(filled.parts[0].qty, 2, 'and change nothing else about that line');
  assert.deepEqual(missingRequired(filled), [], 'the job is complete once both answers land');

  // The model rewords descriptions constantly. One gap and one price is unambiguous, because
  // the text we sent named the part.
  const reworded = applyDraft(asked, { parts: [{ desc: 'clamps', cost: 34 }] }).job;
  assert.equal(reworded.parts[0].cost, 34);

  // A figure the mechanic typed is final. Same rule as every other field in the merge.
  const typed = job({ parts: [{ desc: 'hose clamps', qty: 2, cost: 12 }] });
  assert.equal(applyDraft(typed, { parts: [{ desc: 'hose clamps', cost: 34 }] }).job.parts[0].cost,
    12, 'the draft never overwrites a price someone entered');

  // Two lines waiting and two prices offered: matched by name, never by position.
  const pair = job({ parts: [{ desc: 'coolant', qty: 1, cost: 0 }, { desc: 'hose clamps', qty: 2, cost: 0 }] });
  const byName = applyDraft(pair, {
    parts: [{ desc: 'hose clamps', cost: 34 }, { desc: 'coolant', cost: 19 }],
  }).job;
  assert.deepEqual(byName.parts.map((p) => p.cost), [19, 34], 'order of the draft must not decide');

  // Two gaps and one price that matches neither. This is where guessing would put a number on
  // the wrong line and text it to a customer, so it must refuse and leave the job blocked.
  const guessed = applyDraft(pair, { parts: [{ desc: 'something else', cost: 34 }] }).job;
  assert.deepEqual(guessed.parts.map((p) => p.cost), [0, 0],
    'an unmatchable price is left out rather than put on a line at random');
  assert.ok(missingRequired(guessed).includes('a cost for every part'));
});

test('applyDraft() fills a missing amount on an extra the same way', () => {
  // Same array-shaped bug, quieter: an extra carrying an amount is what satisfies "labor hours
  // or a flat price", so a dropped amount leaves the job blocked on labor.
  const asked = job({ laborHours: 0, extras: [{ desc: 'Shop fee', amount: 0 }] });
  assert.ok(missingRequired(asked).some((m) => /hours|price/i.test(m)));
  const { job: filled } = applyDraft(asked, { extras: [{ desc: 'Shop fee', amount: 75 }] });
  assert.equal(filled.extras[0].amount, 75);
  assert.ok(!missingRequired(filled).some((m) => /hours|price/i.test(m)));
});

test('applyDraft() drops the empty rows strict tool use forces the model to send', () => {
  const { job: next } = applyDraft(blankJob('2026-11-19'), {
    parts: [{ desc: 'Starter', qty: '1', cost: '612' }, { desc: '', qty: '', cost: '' }],
    extras: [{ desc: '', amount: '' }],
  });
  assert.deepEqual(next.parts, [{ desc: 'Starter', qty: 1, cost: 612, customerSupplied: false }]);
  assert.deepEqual(next.extras, []);
});

test('applyDraft() returns the questions instead of discarding them', () => {
  const { questions } = applyDraft(blankJob('2026-11-19'), {
    work: 'Replaced starter',
    questions: ['Who paid for the starter?', '  ', 'Was this a road call?'],
  });
  assert.deepEqual(questions, ['Who paid for the starter?', 'Was this a road call?']);
});

test('applyDraft() survives a draft with missing or malformed fields', () => {
  assert.deepEqual(applyDraft(blankJob('2026-11-19'), {}).questions, []);
  assert.deepEqual(applyDraft(blankJob('2026-11-19'), null).questions, []);
  const { job: next } = applyDraft(blankJob('2026-11-19'), { parts: 'not an array' });
  assert.deepEqual(next.parts, []);
});

test('applyDraft() never mutates the job it was given', () => {
  const original = job({ billTo: '' });
  applyDraft(original, { billTo: 'Acme' });
  assert.equal(original.billTo, '', 'the caller decides when to commit the draft');
});

test('applyDraft() only sets noPo when the AI actually says so, never from silence', () => {
  // The whole point of noPo: it is a real answer, not a guess from the field being blank. A
  // draft that just never mentions a PO must leave the human decision in place.
  assert.equal(applyDraft(blankJob('2026-11-19'), { work: 'Oil change' }).job.noPo, false,
    'no PO mentioned at all -- still requires a person, not auto-satisfied');
  assert.equal(applyDraft(blankJob('2026-11-19'), { noPo: true }).job.noPo, true,
    'the mechanic said there is no PO -- satisfied automatically');
  assert.equal(applyDraft(job({ noPo: true }), { noPo: false }).job.noPo, true,
    'a human already answered this -- the AI can never take it back');
});

test('missingBusiness() names what makes an invoice unusable to a customer', () => {
  // The invoice omits blank profile fields silently, so a half-filled profile produced a bill
  // with a total and no way to pay it or call about it.
  assert.deepEqual(missingBusiness(blankProfile('p1')), [
    "the mechanic's business name",
    'a phone number or email so the customer can reach them',
    'an email address for the CSV',
  ], 'a brand-new profile is not ready to invoice anyone');

  const ready = {
    ...blankProfile('p1'),
    businessName: 'Smith Diesel',
    phone: '(303) 555-1234',
    email: 'bud@smithdiesel.com',
  };
  assert.deepEqual(missingBusiness(ready), []);

  // Payments are not part of the MVP, so an invoice that does not say how to pay is still a
  // finished invoice. The field stays for mechanics who want it printed.
  assert.deepEqual(missingBusiness({ ...ready, payInstructions: '' }), [],
    'no payment instructions must never stop an invoice going out');

  // Two different jobs for two different addresses: the first is how a customer reaches the
  // mechanic, the second is where the QuickBooks CSV goes. An email satisfies both; a phone
  // alone satisfies only the first.
  assert.deepEqual(missingBusiness({ ...ready, phone: '' }), []);
  assert.deepEqual(missingBusiness({ ...ready, email: '' }), ['an email address for the CSV']);
  assert.deepEqual(missingBusiness({ ...ready, phone: '', email: '' }), [
    'a phone number or email so the customer can reach them',
    'an email address for the CSV',
  ]);

  // The placeholder name counts as missing, not as a business.
  assert.deepEqual(missingBusiness({ ...ready, businessName: 'New mechanic' }),
    ["the mechanic's business name"]);
});

test('missingBusiness() wants a labor rate but tolerates every other zero', () => {
  const ready = {
    ...blankProfile('p1'),
    businessName: 'Smith Diesel',
    phone: '(303) 555-1234',
    email: 'bud@smithdiesel.com',
    payInstructions: 'Check to Smith Diesel LLC',
  };

  assert.deepEqual(missingBusiness({ ...ready, laborRate: 0 }), ['an hourly labor rate'],
    'zero labor prices the main charge on almost every invoice at nothing');

  // Each of these is a real answer: plenty of mechanics do not bill drive time or supplies,
  // add no markup, or charge no tax.
  assert.deepEqual(missingBusiness({
    ...ready, driveRate: 0, roadCallFee: 0, shopSupplies: 0, partsMarkup: 0, partsTax: 0,
  }), []);
});

test('csvFor() writes one QuickBooks row per line item', () => {
  const csv = csvFor([{
    number: 1001,
    job: job({
      billTo: 'Mountain Freight', work: 'Replaced starter', laborHours: 2, po: 'PO-88',
      unit: '417', vin: '1FUJGLDR8CSBG1234',
      parts: [{ desc: 'Starter', qty: 1, cost: 612 }],
    }),
  }], () => RATES);

  const rows = csv.split('\r\n');
  assert.equal(rows.length, 4, 'header, labor, part, and the sales tax on that part');
  assert.ok(rows[0].startsWith('InvoiceNo,Customer,InvoiceDate'));
  assert.ok(rows[1].includes('"11/19/2026"'), 'QuickBooks wants M/D/YYYY, not ISO');
  assert.ok(rows[1].includes('"PO PO-88 | Unit 417 | VIN 1FUJGLDR8CSBG1234"'));
  assert.ok(rows[1].includes('"N"'), 'labor is untaxed');
  assert.ok(rows[2].includes('"765.00"'), 'the part carries its marked-up rate');
  assert.ok(rows[2].includes('"Y"'), 'the part is taxed');
  assert.ok(rows[2].includes('"7.25%"'));

  // 765.00 * 7.25% = 55.4625, which rounds to 55.46.
  assert.ok(rows[3].includes('"Sales Tax"'), 'the tax the part attracted is its own row');
  assert.ok(rows[3].includes('"55.46"'), 'and it carries the money, not just the rate');
});

test('csvFor() escapes a customer name containing a comma and a quote', () => {
  const csv = csvFor([{
    number: 1002,
    job: job({ billTo: 'Smith, Jr "Bud" Hauling', work: 'PM service', laborHours: 1 }),
  }], () => RATES);
  assert.ok(csv.includes('"Smith, Jr ""Bud"" Hauling"'),
    'an unescaped quote would shift every later column in the import');
});

test('csvFor() handles a blank date and a profile with no terms', () => {
  const csv = csvFor([{
    number: 1003,
    job: job({ billTo: 'Acme', work: 'Tow', laborHours: 1, date: '' }),
  }], () => ({ ...RATES, terms: '' }));
  const row = csv.split('\r\n')[1];
  assert.ok(row.includes('"","","Due on receipt"'), 'terms falls back rather than importing blank');
});

/**
 * The invariant that matters about the CSV: it has to add up to the invoice.
 *
 * This is the check that was missing. `csvFor` emitted the line items and stopped, so every
 * invoice carrying a taxable part produced a CSV totalling the pre-tax subtotal while the
 * texted image showed the real total -- the mechanic's books understating that job, quietly,
 * by exactly the sales tax. Asserting the sum rather than the row contents is the point: any
 * future line type that calc() learns about is covered without touching this test.
 */
test('csvFor() adds up to the same total the mechanic texted their customer', () => {
  const cases = [
    ['taxable part and labor', { laborHours: 2, parts: [{ desc: 'Alternator', cost: 210, qty: 1 }] }],
    ['labor only, no tax at all', { laborHours: 3 }],
    ['parts only', { parts: [{ desc: 'Filter', cost: 40, qty: 2 }] }],
    ['a customer-supplied part earns no tax', {
      laborHours: 1, parts: [{ desc: 'Belt', cost: 0, qty: 1, customerSupplied: true }],
    }],
    ['drive time, road call and supplies alongside parts', {
      laborHours: 1.5, driveHours: 1, roadCall: true,
      parts: [{ desc: 'Starter', cost: 318.4, qty: 1 }],
    }],
    ['a flat charge with parts under it', {
      extras: [{ desc: 'Agreed price', amount: 650 }],
      parts: [{ desc: 'Hose', cost: 72.5, qty: 3 }],
    }],
  ];

  for (const [name, overrides] of cases) {
    const p = blankProfile('p1');
    const j = job({ billTo: 'Acme Freight', work: 'Roadside repair', ...overrides });
    const total = calc(p, j).total;

    const sum = csvFor([{ number: 1001, job: j }], () => p)
      .split('\r\n').slice(1)
      .reduce((t, line) => t + num(line.split('","')[10]), 0);

    assert.equal(cents(sum), total, `${name}: CSV sums to ${sum}, invoice says ${total}`);
  }
});

test('csvFor() leaves out the tax line when there is no tax to charge', () => {
  const p = { ...blankProfile('p1'), partsTax: 0 };
  const j = job({ billTo: 'Acme', work: 'Oil', parts: [{ desc: 'Oil', cost: 60, qty: 1 }] });
  const csv = csvFor([{ number: 1001, job: j }], () => p);
  assert.ok(!csv.includes('Sales Tax'),
    'a zero tax rate should not import a $0.00 tax line into the books');
});

test('csvFor() names the rate it actually charged on the tax line', () => {
  const p = { ...blankProfile('p1'), partsTax: 7.25 };
  const j = job({ billTo: 'Acme', work: 'Oil', parts: [{ desc: 'Oil', cost: 100, qty: 1 }] });
  const taxRow = csvFor([{ number: 1001, job: j }], () => p)
    .split('\r\n').find((r) => r.includes('Sales Tax'));
  assert.ok(taxRow, 'there is a tax row');
  assert.ok(taxRow.includes('Sales tax (7.25% on parts)'),
    'the description says the rate, because QuickBooks will not be computing it');
  assert.ok(taxRow.includes('"N",""'), 'the tax line is not itself taxable');
});

test('blankSettings() starts off with nothing to text and nothing automatic', () => {
  const s = blankSettings();
  assert.equal(s.notifyOnNewJob, false);
  assert.deepEqual(s.notifyNumbers, []);

  // The two that act on a mechanic's behalf. A default of true here would start texting
  // mechanics, or sending invoices nobody read, the next time the app loaded.
  assert.equal(s.autoAskMissing, false);
  assert.equal(s.autoPilot, false);
});

test('readSettings() copes with whatever shape the cloud column actually holds', () => {
  assert.deepEqual(readSettings(null), blankSettings(), 'a brand new row, or none at all');
  assert.deepEqual(readSettings({}), blankSettings(), 'a row nobody has saved into yet');
  assert.deepEqual(
    readSettings({ notifyOnNewJob: true, notifyNumbers: ['(303) 555-0100', 2] }),
    {
      notifyOnNewJob: true,
      notifyNumbers: ['(303) 555-0100', '2'],
      autoAskMissing: false,
      autoPilot: false,
    },
    'every entry is coerced to a string so the input it is bound to never chokes on a number',
  );
  assert.deepEqual(
    readSettings({ notifyOnNewJob: 'yes', notifyNumbers: 'not an array' }),
    { notifyOnNewJob: true, notifyNumbers: [], autoAskMissing: false, autoPilot: false },
    'a malformed column degrades to the safe default rather than throwing',
  );

  // A settings row saved before these two keys existed. Absent has to read as off, because
  // that row is what every live project has until somebody opens Settings and saves.
  const old = readSettings({ notifyOnNewJob: true, notifyNumbers: [] });
  assert.equal(old.autoAskMissing, false, 'a row predating the toggle is not opted in by it');
  assert.equal(old.autoPilot, false);

  assert.deepEqual(
    readSettings({ autoAskMissing: 1, autoPilot: 'on' }),
    { notifyOnNewJob: false, notifyNumbers: [], autoAskMissing: true, autoPilot: true },
    'a truthy value saved by hand still reads as on',
  );
});

test('alertNumbers() only hands back numbers Twilio would actually accept', () => {
  const s = { notifyNumbers: ['(303) 555-0100', '555-0100', '', 'not a phone', '13035550100'] };
  assert.deepEqual(alertNumbers(s), ['+13035550100'],
    'a real ten-digit number survives once, a half-typed one and text do not');
});

// ---------------------------------------------------------------------------
// The browser rules and the Edge Function rules have to stay the same rules
// ---------------------------------------------------------------------------

/**
 * Every job shape that changes the answer, crossed against the others.
 *
 * Built rather than listed because the point is coverage of the combinations: a rule that reads
 * one field right in isolation and wrong next to another is exactly the drift this guards.
 */
function driftMatrix() {
  const out = [];
  for (const billTo of ['', 'Acme Freight']) {
    for (const work of ['', 'Replaced the alternator', 'Put $30 of oil in it']) {
      for (const labor of [{}, { laborHours: 2 }, { extras: [{ desc: 'Flat', amount: 400 }] }]) {
        for (const date of ['', '2026-11-19']) {
          for (const po of [{}, { po: '4471' }, { noPo: true }]) {
            for (const parts of [
              [],
              [{ desc: 'Alternator', cost: 210 }],
              [{ desc: 'Alternator', cost: 0 }],
              [{ desc: 'Filter', cost: 0, customerSupplied: true }],
              [{ desc: '', cost: 0 }],
            ]) {
              out.push({ ...blankJob(date), billTo, work, date, parts, ...labor, ...po });
            }
          }
        }
      }
    }
  }
  return out;
}

test('the Edge Functions and the app agree on what a job is missing', () => {
  const jobs = driftMatrix();
  assert.ok(jobs.length > 500, `the matrix should be broad, got ${jobs.length}`);

  for (const j of jobs) {
    assert.deepEqual(
      serverMissingFields(j), missingFields(j),
      `required.js and core.js disagree on ${JSON.stringify(j)}`,
    );
    assert.deepEqual(serverPricesInProse(j), pricesInProse(j));

    // The ask button's enabled state and the text's contents have to come from the same idea of
    // "a mechanic could answer this". Drift either way is a bug a person sees: a live button
    // that sends nothing, or a dead one on a job the mechanic could have fixed in a sentence.
    assert.deepEqual(
      askableMissing(j), askable(serverMissingFields(j)),
      `core.js and required.js disagree on what is askable for ${JSON.stringify(j)}`,
    );

    // And the two have to be consistent about silence: whenever there is nothing askable, the
    // text must be empty, and whenever there is, it must not be.
    assert.equal(
      askText(serverMissingFields(j), j) === '', askableMissing(j).length === 0,
      `an empty ask text must mean nothing was askable for ${JSON.stringify(j)}`,
    );

    // The review screen prefills its editable box from core.js so it can show the admin what
    // will be sent the moment the screen opens. The function sends required.js's version. If the
    // two ever differ, the box is lying about what the button does -- so they must be identical
    // character for character, not merely equivalent.
    assert.equal(
      askSmsText(j), askText(serverMissingFields(j), j),
      `the box and the text actually sent differ for ${JSON.stringify(j)}`,
    );
  }
});

test('askableMissing() covers every gap a mechanic can answer, and no others', () => {
  // The two buttons sit next to each other and must never both be available: an invoice with a
  // gap cannot go to a customer, and one without a gap has nothing to ask about. The only case
  // where both are dead is a price our parser stranded in the description, which is a person's
  // job either way.
  const complete = {
    billTo: 'Koby Repair', work: 'Replaced upper radiator hose', laborHours: 2.5,
    date: '2026-12-12', noPo: true, parts: [{ desc: 'hose', qty: 1, cost: 50 }], extras: [],
  };
  assert.deepEqual(missingFields(complete), [], 'the control job is genuinely complete');
  assert.deepEqual(askableMissing(complete), [], 'so there is nothing to ask about');

  for (const [label, job] of [
    ['no bill-to', { ...complete, billTo: '' }],
    ['no labor and no flat charge', { ...complete, laborHours: 0 }],
    ['no PO and no no-PO', { ...complete, noPo: false }],
    ['an unpriced part', { ...complete, parts: [{ desc: 'hose', qty: 1, cost: 0 }] }],
  ]) {
    assert.ok(missingFields(job).length > 0, `${label}: sending should be blocked`);
    assert.ok(askableMissing(job).length > 0, `${label}: the mechanic can answer this`);
  }

  // The one gap that blocks sending and still must not text the mechanic.
  const stranded = { ...complete, work: 'Replaced the hose, $30 of coolant' };
  assert.ok(missingFields(stranded).includes('prosePrices'));
  assert.deepEqual(askableMissing(stranded), [],
    'our parser stranded that price, so asking would be asking them to fix our bug');
  assert.equal(askText(missingFields(stranded), stranded), '');
});

test('missingRequired() is still exactly the labels the review screen had', () => {
  // The keys are new; these words are not. They are what the team reads on screen.
  //
  // No 'job date' in this list, and that is not an omission: `blankJob` falls back to today, so
  // a job built through the app always carries a date and that rule never fires. It is kept
  // because a draft assembled anywhere else can still arrive without one.
  assert.deepEqual(missingRequired(blankJob('')), [
    'who to bill', 'what was done', 'labor hours or a flat charge',
    'a PO number, or the no-PO box ticked',
  ]);
  assert.deepEqual(missingFields({}), [
    'billTo', 'work', 'labor', 'date', 'po',
  ], 'a bare object, with no blankJob default under it, does report the date');
  assert.deepEqual(
    missingRequired(job({ billTo: 'A', work: 'Put $30 of oil in', laborHours: 1, noPo: true })),
    ['$30 moved out of the description into a part or a charge'],
    'the prose-price label still names the price it found',
  );
});

test('askText() asks a mechanic only what a mechanic can answer', () => {
  assert.equal(askText([]), '', 'nothing missing, nothing sent');

  // The one case that must stay silent. A price our parser left in the description is our bug;
  // asking the mechanic to resend it gets the same words back.
  assert.deepEqual(askable(['prosePrices']), []);
  assert.equal(askText(['prosePrices']), '',
    'a stranded price is for a human to fix, not something to text about');

  assert.equal(
    askText(['billTo']),
    'QuickTurn: almost got your invoice. Still need: Who to bill. Just text us back. Thanks, we appreciate it!',
    'one missing field reads as a sentence, not a list of one, and keeps its own capitals',
  );

  const two = askText(['billTo', 'po']);
  assert.ok(two.includes('1. Who to bill') && two.includes('2. PO number (or reply NO PO)'));
  assert.ok(two.includes('Just text us back with these.'));

  // A stranded price alongside real gaps drops out of the list but does not silence it.
  assert.equal(askText(['billTo', 'prosePrices']), askText(['billTo']));
});

test('smsSegments() counts what a message will really cost', () => {
  // The box on the review screen says "2 texts" before anyone presses send, so this has to be
  // right about the thing that surprises people: one unusual character re-prices the whole
  // message, because it drops the segment from 160 characters to 70.
  assert.deepEqual(smsSegments(''), { chars: 0, segments: 0, unicode: false });

  const a160 = 'a'.repeat(160);
  assert.deepEqual(smsSegments(a160), { chars: 160, segments: 1, unicode: false });
  assert.deepEqual(smsSegments(a160 + 'a'), { chars: 161, segments: 2, unicode: false });

  // One em-dash in an otherwise short message, and it is still one text -- but the ceiling
  // dropped from 160 to 70 underneath it.
  const dashed = 'Still need the PO — text it back';
  assert.equal(smsSegments(dashed).unicode, true);
  assert.equal(smsSegments(dashed).segments, 1);

  const seventy = 'b'.repeat(69) + '—';
  assert.deepEqual(smsSegments(seventy), { chars: 70, segments: 1, unicode: true });
  assert.equal(smsSegments('b'.repeat(70) + '—').segments, 2,
    'one character past 70 is two texts once it is UCS-2');

  // What the generated ask is allowed to cost. One job missing one thing is the common case and
  // has to stay a single text. A job missing three gets two, which is the price of saying "text
  // us back" rather than "text it back" and thanking them for it -- about a cent, against a
  // mechanic who reads the first version and texts their customer instead of us.
  //
  // Both must stay GSM-7 whatever the wording does. One stray dash drops the ceiling from 160
  // characters to 70 and doubles a message nobody changed.
  const one = askSmsText({
    billTo: 'Mountain Freight', work: 'Replaced hose', laborHours: 2, date: '2026-12-12',
    po: '4417', parts: [{ desc: 'upper radiator hose', cost: 0 }], extras: [],
  });
  assert.ok(one.length > 0);
  assert.equal(smsSegments(one).segments, 1,
    `an ask for one thing must be one text, got ${one.length} chars`);
  assert.equal(smsSegments(one).unicode, false);

  const many = askSmsText({
    billTo: '', work: 'Replaced hose', laborHours: 2, date: '2026-12-12', noPo: false,
    parts: [{ desc: 'upper radiator hose', cost: 0 }], extras: [],
  });
  assert.ok(many.length > 0);
  assert.ok(smsSegments(many).segments <= 2,
    `an ask for three things must not run past two texts, got ${many.length} chars`);
  assert.equal(smsSegments(many).unicode, false);
});

test('askText() names the parts it wants a price for', () => {
  // "Cost of each part" is fine beside a list on a screen. Over text the mechanic cannot see the
  // list: on a job where they mentioned four things and priced two, "each part" makes them guess
  // which two are wanted, and guessing wrong costs another round trip.
  const base = {
    billTo: 'Koby Repair', work: 'Replaced hose', laborHours: 2.5, date: '2026-12-12', noPo: true,
  };
  const ask = (parts) => askText(serverMissingFields({ ...base, parts }), { ...base, parts });

  assert.match(ask([{ desc: 'upper radiator hose', cost: 0 }]),
    /Still need: Cost of the upper radiator hose\./);

  assert.match(ask([{ desc: 'upper radiator hose', cost: 0 }, { desc: 'coolant', cost: 0 }]),
    /Cost of the upper radiator hose and coolant/);

  // The priced one is not asked about again, which is the whole point of naming them.
  const mixed = ask([
    { desc: 'upper radiator hose', cost: 0 },
    { desc: 'coolant', cost: 30 },
    { desc: 'hose clamps', cost: 0 },
  ]);
  assert.match(mixed, /Cost of the upper radiator hose and hose clamps/);
  assert.ok(!mixed.includes('coolant'), 'a part that already has a price is not asked about');

  // Past three it is a paragraph, not an instruction.
  assert.match(ask([
    { desc: 'hose', cost: 0 }, { desc: 'coolant', cost: 0 },
    { desc: 'clamps', cost: 0 }, { desc: 'thermostat', cost: 0 },
  ]), /Cost of each part/);

  // The customer brought it; its price is not the mechanic's to give.
  assert.equal(ask([{ desc: 'hose', cost: 0, customerSupplied: true }]), '');
});

test('a part name cannot push the ask into UCS-2 or a second segment', () => {
  // Part descriptions come out of the AI, so they can carry a curly quote or a degree sign that
  // nothing in our code put there. One of those flips the message from 160 characters a segment
  // to 70 and bills accordingly, so naming parts has to sanitise them.
  const job = {
    billTo: 'Koby Repair', work: 'Replaced hose', laborHours: 2, date: '2026-12-12', noPo: true,
    parts: [{ desc: 'Donaldson “heavy duty” filter ° — 240µm', cost: 0 }],
  };
  const text = askText(serverMissingFields(job), job);

  assert.ok(text.includes('Donaldson'), 'the useful part of the name survives');
  for (const ch of text) {
    const c = ch.codePointAt(0);
    assert.ok(c === 10 || (c >= 32 && c <= 126),
      `${JSON.stringify(ch)} (U+${c.toString(16)}) would force UCS-2`);
  }
  assert.ok(text.length <= 160, `one segment, got ${text.length}`);
});

test('askText() stays inside GSM-7 so one text does not bill as three', () => {
  // A US carrier sends GSM-7 at 160 characters a segment. One character outside it -- a curly
  // quote, an em-dash, the kind of thing an editor substitutes without being asked -- drops the
  // whole message to UCS-2 at 70 characters, so a one-part ask quietly becomes a three-part one
  // and bills that way. Every printable ASCII character is safe (a few cost two characters via
  // the extension table, none force UCS-2), so the check is simply: nothing exotic.
  const safe = (ch) => {
    const c = ch.charCodeAt(0);
    return c === 10 || c === 13 || (c >= 32 && c <= 126);
  };

  for (const keys of [
    ['billTo'], ['work'], ['labor'], ['date'], ['po'], ['partCost'],
    ['billTo', 'work', 'labor', 'date', 'po', 'partCost'],
  ]) {
    const text = askText(keys);
    for (const ch of text) {
      assert.ok(safe(ch), `non-GSM-7 character ${JSON.stringify(ch)} in: ${text}`);
    }
  }
});

test('askText() fits every combination into a sane number of segments', () => {
  // All six at once is the worst case and still has to arrive as a readable text.
  const worst = askText(['billTo', 'work', 'labor', 'date', 'po', 'partCost']);
  assert.ok(worst.length < 320, `six asks should fit two segments, got ${worst.length}`);
});

test('invoiceSmsText() stays inside GSM-7, so one invoice is one billed segment', () => {
  const p = blankProfile('p1');
  const inv = {
    number: 1042,
    job: job({ billTo: 'Mountain Freight Services', work: 'Replaced starter', laborHours: 2,
      parts: [{ desc: 'Starter', cost: 612, qty: 1 }] }),
  };
  const text = invoiceSmsText(p, inv);

  // This carried an em-dash once. One character outside GSM-7 encodes the whole message as
  // UCS-2, which drops a segment from 160 characters to 70 -- so the dash alone made every
  // invoice QuickTurn texts cost two segments instead of one.
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    assert.ok(c === 10 || c === 13 || (c >= 32 && c <= 126),
      `non-GSM-7 character ${JSON.stringify(ch)} in the invoice text: ${text}`);
  }
  assert.ok(text.length <= 160,
    `the invoice text has to fit one segment, got ${text.length}: ${text}`);

  assert.ok(text.includes('#1042'), 'the mechanic can tell which invoice this is');
  assert.ok(text.includes('Mountain Freight Services'), 'and who it is for');
  assert.ok(text.includes('$'), 'and what it came to');
  assert.ok(/Forward this image/.test(text), 'and what to do with it');
});

test('a customer name cannot put a link or a UCS-2 character in the invoice text', () => {
  // The old test here passed a clean name, so it checked the template and never the name that
  // gets interpolated into it. The name comes out of the AI reading a mechanic's words, and it
  // goes out on every single job -- a link in it is an A2P problem, not a cosmetic one.
  const LINK = /https?:\/\/|www\.|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|co|us|biz|info|app|dev|link|me)\b/i;
  const p = blankProfile('p1');

  const hostile = [
    'Acme.com Trucking', 'www.quickturn.com', 'http://evil.io/redirect',
    'Bob’s Diesel — Ogden', 'José Hauling', 'Fleet.co',
    'Intermountain Regional Freight and Logistics Company LLC and Partners',
  ];
  for (const billTo of hostile) {
    const text = invoiceSmsText(p, {
      number: 1042,
      job: job({ billTo, laborHours: 2, parts: [{ desc: 'Starter', cost: 612, qty: 1 }] }),
    });
    assert.ok(!LINK.test(text), `a carrier would read a link in: ${text}`);
    for (const ch of text) {
      const c = ch.codePointAt(0);
      assert.ok(c === 10 || (c >= 32 && c <= 126),
        `${JSON.stringify(ch)} forces UCS-2 and doubles the cost: ${text}`);
    }
    assert.ok(text.length <= 160, `must stay one segment, got ${text.length}: ${text}`);
  }

  // Readable, not merely safe. A mechanic has to recognise who the invoice is for, so the
  // letters are kept wherever there is a GSM-7 equivalent rather than blanked.
  assert.equal(smsSafeName('Acme.com Trucking'), 'Acme Trucking');
  assert.equal(smsSafeName('José Hauling'), 'Jose Hauling');
  assert.equal(smsSafeName('Bob’s Diesel — Ogden'), "Bob's Diesel - Ogden");
  assert.equal(smsSafeName('Mountain Freight Co.'), 'Mountain Freight Co.', 'an ordinary name is untouched');
});

test('phoneClashes() finds two mechanics claiming one number', () => {
  // This really happened: two "RF Repair" profiles shared a number and disagreed about the
  // labor rate ($115 against $125) and the email. sms-inbound matches with `limit 1` and no
  // ordering, so which one billed the job was genuinely unpredictable, and nothing warned
  // anyone -- it was found by reading the live table.
  const a = { ...blankProfile('a'), businessName: 'RF Repair', phone: '8013582681' };
  const b = { ...blankProfile('b'), businessName: 'RF Repair (old)', phone: '8013582681' };
  const c = { ...blankProfile('c'), businessName: 'Koby Repair', phone: '8326092284' };

  const hit = phoneClashes(a, [a, b, c]);
  assert.equal(hit.length, 1, 'one clash, and never with itself');
  assert.equal(hit[0].businessName, 'RF Repair (old)');
  assert.deepEqual(hit[0].numbers, ['+18013582681']);
  assert.deepEqual(phoneClashes(c, [a, b, c]), [], 'a number nobody shares is not a clash');

  // Archiving does not clear the number -- the row is rebuilt from the profile on every save --
  // so an archived duplicate collides exactly as hard and has to still be reported.
  const archived = { ...b, archived: true };
  const still = phoneClashes(a, [a, archived, c]);
  assert.equal(still.length, 1, 'an archived profile still holds the number');
  assert.equal(still[0].archived, true, 'and the warning has to say so, or the fix looks done');

  // Matched after normalising, since the two profiles will rarely be typed the same way.
  const typed = { ...blankProfile('d'), businessName: 'Same number, typed differently', textFrom: '(801) 358-2681' };
  assert.equal(phoneClashes(a, [a, typed]).length, 1, '(801) 358-2681 is 8013582681');

  // A profile with no number at all must not match every other empty one.
  const blank1 = { ...blankProfile('e'), phone: '', textFrom: '' };
  const blank2 = { ...blankProfile('f'), phone: '', textFrom: '' };
  assert.deepEqual(phoneClashes(blank1, [blank1, blank2]), [],
    'two profiles with no number do not clash');
});

test('the link TLDs here match the ones the server refuses', async () => {
  // Two copies of one list. If the server learns a new TLD and this does not, a customer name
  // ending in it is sanitised by nobody and goes out as a link.
  const src = await readFile(
    join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8',
  );
  const m = src.match(/\(\?:((?:[a-z]+\|)+[a-z]+)\)\\b\/i;/);
  assert.ok(m, 'could not find the server link pattern to compare against');
  assert.deepEqual([...LINK_TLDS].sort(), m[1].split('|').sort(),
    'core.js and draft-invoice disagree about what looks like a link');
});

test('invoiceSmsText() still fits one segment for a long customer name', () => {
  const p = blankProfile('p1');
  const inv = {
    number: 10042,
    job: job({ billTo: 'Intermountain Regional Freight and Logistics Company',
      laborHours: 8, parts: [{ desc: 'Engine', cost: 9800, qty: 1 }] }),
  };
  const text = invoiceSmsText(p, inv);
  assert.ok(text.length <= 160,
    `a long customer name must not push the invoice text to two segments, got ${text.length}`);
});

// --- Payment terms said for one job, and the after-hours call-out (Dec 29, 2026) -------------

test('termsOf(): the job\'s own terms win, then Settings, then Due on receipt', () => {
  assert.equal(termsOf({ terms: 'Net 30' }, { terms: 'Net 15' }), 'Net 15');
  assert.equal(termsOf({ terms: 'Net 30' }, { terms: '  ' }), 'Net 30');
  assert.equal(termsOf({ terms: '' }, {}), 'Due on receipt');
  assert.equal(termsOf(null, null), 'Due on receipt');
});

test('dueDays() reads the ways mechanics say terms', () => {
  assert.equal(dueDays('Due on receipt'), 0);
  assert.equal(dueDays('Net 15'), 15);
  assert.equal(dueDays('net 30'), 30);
  assert.equal(dueDays('due in 45 days'), 45);
  assert.equal(dueDays('two weeks'), 14);
  assert.equal(dueDays('2 weeks'), 14);
  assert.equal(dueDays(''), 0);
  assert.equal(dueDays('when he can'), null);
});

test('dueDateOf() counts the days from the job date', () => {
  assert.equal(dueDateOf('2026-12-29', 'Net 15'), '2027-01-13');
  assert.equal(dueDateOf('2026-12-29', 'Due on receipt'), '2026-12-29');
  assert.equal(dueDateOf('', 'Net 15'), '');
});

test('applyDraft() takes spoken terms and an after-hours call, never over what was typed', () => {
  const { job: j } = applyDraft(job({}), { terms: 'Net 15', afterHours: true, roadCall: true });
  assert.equal(j.terms, 'Net 15');
  assert.equal(j.afterHours, true);
  const { job: kept } = applyDraft(job({ terms: 'Net 30' }), { terms: 'Net 15' });
  assert.equal(kept.terms, 'Net 30');
  const { job: none } = applyDraft(job({}), { terms: '', afterHours: false });
  assert.equal(none.terms, '');
  assert.equal(none.afterHours, false);
});

test('calc() adds the after-hours fee on top of the road call, only when one is set', () => {
  const p = { ...RATES, roadCallFee: 150, afterHoursFee: 200 };
  const lines = calc(p, job({ roadCall: true, afterHours: true })).lines;
  assert.deepEqual(lines.map((l) => [l.kind, l.amount]), [['Road call', 150], ['After-hours call-out', 200]]);
  assert.equal(calc({ ...p, afterHoursFee: 0 }, job({ afterHours: true })).total, 0);
  assert.equal(blankProfile('x').afterHoursFee, 0);
  assert.equal(blankJob('2026-12-29').afterHours, false);
  assert.equal(blankJob('2026-12-29').terms, '');
});

test('csvFor() writes the job\'s terms and the due date they give', () => {
  const csv = csvFor([{ number: 1009, job: job({ date: '2026-12-29', billTo: 'Red Rock', laborHours: 4, terms: 'Net 15' }) }],
    () => ({ ...RATES, terms: 'Due on receipt' }));
  const row = csv.split('\n')[1];
  assert.ok(row.includes('"12/29/2026","01/13/2027","Net 15"'), row);
});

test('taxLabor: labor is taxed with the parts when the mechanic\'s state taxes it', () => {
  const p = { ...RATES, laborRate: 100, partsMarkup: 0, partsTax: 7.45 };
  const j = job({ laborHours: 2, parts: [{ desc: 'Filter', qty: 1, cost: 50 }] });
  assert.equal(calc(p, j).tax, 3.73, 'parts only: 7.45% of $50');
  const t = calc({ ...p, taxLabor: true }, j);
  assert.equal(t.tax, 18.63, '7.45% of $250');
  assert.equal(t.lines.find((l) => l.kind === 'Labor').taxable, true);
  assert.equal(taxLabel({ partsTax: 7.45, taxLabor: true }), 'Sales tax (7.45% on parts and labor)');
  assert.equal(taxLabel({ partsTax: 7.25 }), 'Sales tax (7.25% on parts)');
  assert.equal(blankProfile('x').taxLabor, false);
});

test('invoice style: their line names, the work on the labor line, parts on one line (RF Repair)', () => {
  const p = { ...RATES, laborRate: 115, partsMarkup: 0, partsTax: 7.45, taxLabor: true,
    laborItem: 'Repair', partsItem: 'Parts', workOnLabor: true, lumpParts: true };
  const j = job({ unit: '004', laborHours: 14.25, work: 'Install new axle\nAdd axle oil',
    parts: [{ desc: 'Brake pads', qty: 2, cost: 50 }, { desc: 'Axle oil', qty: 1, cost: 30 },
      { desc: 'Batteries', qty: 2, cost: 0, customerSupplied: true }] });
  const t = calc(p, j);
  assert.deepEqual(t.lines.map((l) => [l.kind, l.amount, l.taxable]),
    [['Repair', 1638.75, true], ['Parts', 130, true]]);
  assert.equal(t.lines[0].desc, 'Unit 004:\n\nInstall new axle\nAdd axle oil');
  assert.equal(t.lines[1].desc, 'Brake pads (x2)\nAxle oil\nBatteries \u2014 customer supplied (x2)');
  assert.equal(t.tax, 131.77, '7.45% of 1768.75');
  assert.equal(workWriteUp({ unit: '14', work: 'Fixed it' }), 'Unit 14:\n\nFixed it');
  assert.equal(workWriteUp({ work: 'Fixed it' }), 'Fixed it');
});

test('invoice style defaults keep QuickTurn\'s original layout', () => {
  const t = calc(RATES, job({ laborHours: 1, parts: [{ desc: 'A', cost: 10 }, { desc: 'B', cost: 10 }] }));
  assert.deepEqual(t.lines.map((l) => l.kind), ['Labor', 'Parts', 'Parts']);
  assert.equal(t.lines[0].desc, 'Labor');
  const b = blankProfile('x');
  assert.deepEqual([b.laborItem, b.partsItem, b.workOnLabor, b.lumpParts], ['Labor', 'Parts', false, false]);
});
