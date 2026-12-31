/**
 * Tests for the rep dialer: its templates, its rules, and the shapes it sends to Notion.
 *
 * Run with: node --test sell/js/sell.test.mjs (or `npm test`, which runs it with the app's).
 *
 * The save rules and the Notion shapes live under supabase/functions/_shared/ so the Edge
 * Function can use them; they are plain JS precisely so this file can test them. The function
 * itself is Deno and is not covered here -- type-check it with `npx deno@2 check`.
 */

import '../../app/js/browser-stub.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { compile } from '@vue/compiler-dom';

const here = dirname(fileURLToPath(import.meta.url));
const componentsDir = join(here, 'components');

// A configured project and a live session, so the store's network paths can be exercised against
// a stubbed fetch. Set before any dialer module is imported, since cloud.js reads both on import.
globalThis.QT_CONFIG = { supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'anon' };
localStorage.setItem('qt_sales_session_v1', JSON.stringify({
  access_token: 't', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, email: 'trevor@example.com',
}));

const rules = await import('../../supabase/functions/_shared/sales-rules.js');
const notion = await import('../../supabase/functions/_shared/sales-notion.js');
const core = await import('./core.js');
const store = await import('./store.js');

// ---------------------------------------------------------------------------
// Templates and styles
// ---------------------------------------------------------------------------

const componentFiles = async () => (await readdir(componentsDir)).filter((f) => f.endsWith('.js'));
const templateOf = (source) => source.match(/template:\s*`([\s\S]*?)`,?\s*\n\};/);

test('every dialer template compiles', async () => {
  const files = await componentFiles();
  assert.ok(files.length >= 8, `expected the component files, found ${files.length}`);
  for (const file of files) {
    const source = await readFile(join(componentsDir, file), 'utf8');
    const match = templateOf(source);
    assert.ok(match, `no template found in ${file}`);
    assert.doesNotThrow(() => compile(match[1], { onError: (e) => { throw new Error(`${file}: ${e.message}`); } }));
  }
});

test('no dialer template references a binding its setup() does not return', async () => {
  store.init();
  for (const file of await componentFiles()) {
    const component = (await import(`./components/${file}`)).default;
    const bindings = new Set(Object.keys(component.setup() || {}));
    for (const name of Object.keys(component.components || {})) bindings.add(name);
    for (const name of Object.keys(component.props || {})) bindings.add(name);
    const { code } = compile(component.template, { prefixIdentifiers: true, mode: 'module' });
    for (const m of code.matchAll(/_ctx\.([a-zA-Z_$][\w$]*)/g)) {
      assert.ok(bindings.has(m[1]), `${file}: template reads "${m[1]}" but setup() returns ${[...bindings].sort().join(', ')}`);
    }
  }
});

/** Both stylesheets the page loads, comments stripped: prose about a class is not a rule. */
const styles = async () => {
  const base = await readFile(join(here, '..', '..', 'app', 'app.css'), 'utf8');
  const own = await readFile(join(here, '..', 'sell.css'), 'utf8');
  return (base + '\n' + own).replace(/\/\*[\s\S]*?\*\//g, '');
};

test('every class used in a dialer template has a rule', async () => {
  const css = await styles();
  const defined = new Set([...css.matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((m) => m[1]));
  const runtimeOnly = new Set(['on', 'flash', 'err', 'good', 'bad', 'warn', 'ok']);
  const missing = [];
  for (const file of await componentFiles()) {
    const template = templateOf(await readFile(join(componentsDir, file), 'utf8'))[1];
    for (const m of template.matchAll(/(?<![:\w-])class="([^"{}]+)"/g)) {
      for (const cls of m[1].split(/\s+/).filter(Boolean)) {
        if (!defined.has(cls) && !runtimeOnly.has(cls)) missing.push(`${file}: .${cls}`);
      }
    }
  }
  assert.deepEqual(missing, [], `classes with no rule in app.css or sell.css:\n  ${missing.join('\n  ')}`);
});

test('every CSS variable sell.css reads is defined', async () => {
  const css = await styles();
  const used = new Set([...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((m) => m[1]));
  const defined = new Set([...css.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]));
  assert.deepEqual([...used].filter((v) => !defined.has(v)), []);
});

test('no class in sell.css is both standalone and a modifier across the two sheets', async () => {
  const css = await styles();
  const standalone = new Set();
  const modifierOf = new Map();
  for (const m of css.matchAll(/(^|\})\s*([^{}@]+?)\s*\{/g)) {
    for (const selector of m[2].split(',')) {
      for (const unit of selector.trim().split(/[\s>+~]+/)) {
        const classes = [...unit.matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((c) => c[1]);
        if (!classes.length || /^[a-zA-Z]/.test(unit)) continue;
        if (classes.length === 1) standalone.add(classes[0]);
        else for (const cls of classes.slice(1)) modifierOf.set(cls, unit);
      }
    }
  }
  for (const [cls, unit] of modifierOf) {
    assert.ok(!standalone.has(cls), `".${cls}" has its own rule AND modifies "${unit}"`);
  }
});

// ---------------------------------------------------------------------------
// The browser and the server agree
// ---------------------------------------------------------------------------

test('the outcome buttons are exactly the outcomes the server accepts, in the same order', () => {
  assert.deepEqual(core.OUTCOMES.map((o) => o.key), rules.OUTCOMES.map((o) => o.key));
});

test('the phone formatting matches on both sides', () => {
  for (const p of ['8015551234', '+1 (801) 555-1234', '1-801-555-1234', '555-1234', '', null]) {
    assert.equal(core.fmtPhone(p), rules.fmtPhone(p));
  }
  assert.equal(core.fmtPhone('+18015551234'), '(801) 555-1234');
});

test('the built-in script is Danny\'s: eight steps, one close, every objection', () => {
  const s = core.DEFAULT_SCRIPT;
  assert.equal(s.steps.length, 8);
  assert.deepEqual(s.steps.filter((x) => x.isClose).map((x) => x.title), ['Close']);
  assert.equal(s.objections.length, 12);
  assert.equal(s.objections.find((o) => o.q === 'Not interested').branches.length, 3);
  assert.match(s.objections.find((o) => o.q === 'What\'s it cost?').say, /\$____/);
  assert.match(core.fillRep(s.steps[0].say, 'Trevor'), /my name's Trevor\./);
});

// ---------------------------------------------------------------------------
// Saving rules
// ---------------------------------------------------------------------------

const TODAY = '2026-12-31';
const lead = { business: 'Smith Diesel', owner: 'Bob', phone: '8015551234', notes: 'Dec 20: No answer', url: 'https://www.notion.so/x' };
const plan = (input, l = lead) => rules.planSave({ input, lead: l, today: TODAY, rep: 'Trevor' });

test('each outcome saves its status and its automatic follow-up', () => {
  const expect = {
    'No answer': ['No answer', '2027-01-02'],
    'Left voicemail': ['Left voicemail', '2027-01-02'],
    'Call back': ['Call back', '2027-01-01'],
    Interested: ['Interested', '2027-01-01'],
    'Setting up': ['Setting up', null],
    'Not interested': ['Not interested', null],
    'Do not contact': ['Do not contact', null],
    'Wrong number': ['Do not contact', null],
  };
  for (const [outcome, [status, followUp]] of Object.entries(expect)) {
    const p = plan({ outcome });
    assert.equal(p.status, status, outcome);
    assert.equal(p.followUp, followUp, outcome);
    assert.equal(p.lastCalled, TODAY);
    assert.equal(p.clearFollowUp, followUp === null, `${outcome} clears its follow-up`);
  }
});

test('Wrong number saves as Do not contact with the reason in the note', () => {
  const p = plan({ outcome: 'Wrong number', notes: 'disconnected' });
  assert.equal(p.status, 'Do not contact');
  assert.equal(p.note, 'Wrong number – disconnected');
  assert.match(p.line, /: Wrong number – disconnected$/);
  assert.match(plan({ outcome: 'Wrong number' }).line, /: Wrong number$/);
});

test('a new dated line goes under the old notes, with the rep on it', () => {
  const p = plan({ outcome: 'No answer', notes: '  rang out  ' });
  assert.equal(p.notes, 'Dec 20: No answer\nDec 31 · Trevor: No answer – rang out');
  assert.equal(plan({ outcome: 'No answer' }, { ...lead, notes: '' }).notes, 'Dec 31 · Trevor: No answer');
});

test('a picked date always wins, and only a picked date goes on the calendar', () => {
  assert.equal(plan({ outcome: 'No answer' }).calendar, false);
  const p = plan({ outcome: 'No answer', followUp: '2027-01-05', followUpTime: '14:30' });
  assert.equal(p.followUp, '2027-01-05');
  assert.equal(p.followUpTime, '14:30');
  assert.equal(p.calendar, true);
  const setup = plan({ outcome: 'Setting up', followUp: '2027-01-03' });
  assert.equal(setup.followUp, '2027-01-03');
  assert.equal(setup.clearFollowUp, false);
  assert.equal(setup.calendar, true);
  // A finished lead with a date still never reaches the calendar.
  assert.equal(plan({ outcome: 'Not interested', followUp: '2027-01-03' }).calendar, false);
  assert.equal(plan({ outcome: 'Wrong number', followUp: '2027-01-03' }).calendar, false);
});

test('Interested and Setting up alert Danny; nothing else does', () => {
  const alerted = rules.OUTCOMES.filter((o) => plan({ outcome: o.key }).alert).map((o) => o.key);
  assert.deepEqual(alerted, ['Interested', 'Setting up']);
});

test('bad input is refused with a reason, not half-saved', () => {
  assert.ok(plan({ outcome: 'Maybe' }).error);
  assert.ok(plan({}).error);
  assert.ok(plan({ outcome: 'Call back', followUp: '2027-02-30x' }).error);
  assert.ok(plan({ outcome: 'Call back', followUp: '2027-01-02', followUpTime: '25:00' }).error);
  assert.ok(plan({ outcome: 'Call back', followUpTime: '10:00' }).error);
});

test('a runaway paste is capped, so it cannot push out the lead\'s history', () => {
  const p = plan({ outcome: 'No answer', notes: 'x'.repeat(10_000) });
  assert.ok(p.note.length <= 1500);
});

test('follow-up dates cross month, year and daylight-saving boundaries by the calendar', () => {
  assert.equal(rules.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(rules.addDays('2027-02-28', 1), '2027-03-01');
  assert.equal(rules.addDays('2027-03-13', 2), '2027-03-15');
  assert.equal(rules.addDays('2027-11-06', 1), '2027-11-07');
});

// ---------------------------------------------------------------------------
// Queues
// ---------------------------------------------------------------------------

const L = (o) => ({ pageId: o.business, phone: '8015551234', status: 'Not called yet', ...o });

test('New holds uncalled leads with a phone: best first calls, then mobile, then state and name', () => {
  const leads = [
    L({ business: 'Zed', state: 'UT' }),
    L({ business: 'Alpha', state: 'UT' }),
    L({ business: 'Mobile Mike', state: 'WY', mobile: true }),
    L({ business: 'Best', state: 'WY', best: true }),
    L({ business: 'Idaho', state: 'ID' }),
    L({ business: 'Blank status', state: 'UT', status: '' }),
    L({ business: 'No phone', phone: '' }),
    L({ business: 'Called', status: 'No answer' }),
  ];
  const q = rules.queues(leads, TODAY);
  assert.deepEqual(q.new.map((l) => l.business), ['Best', 'Mobile Mike', 'Idaho', 'Alpha', 'Blank status', 'Zed']);
});

test('Follow-ups due: the four statuses, due today or earlier, not already called today', () => {
  const leads = [
    L({ business: 'Due today', status: 'Call back', followUp: TODAY }),
    L({ business: 'Overdue', status: 'No answer', followUp: '2026-12-20' }),
    L({ business: 'Tomorrow', status: 'Interested', followUp: '2027-01-01' }),
    L({ business: 'Called today', status: 'Left voicemail', followUp: '2026-12-30', lastCalled: TODAY }),
    L({ business: 'No date', status: 'Call back', followUp: null }),
    L({ business: 'Finished', status: 'Not interested', followUp: '2026-12-01' }),
    L({ business: 'Setting up', status: 'Setting up', followUp: '2026-12-01' }),
    L({ business: 'Interested', status: 'Interested', followUp: '2026-12-29' }),
  ];
  assert.deepEqual(rules.queues(leads, TODAY).followUps.map((l) => l.business), ['Overdue', 'Interested', 'Due today']);
});

test('a background refresh never moves or removes the lead on screen', () => {
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ pageId: id }));
  // b is on screen; the fresh copy dropped b and c and added e.
  const fresh = [{ pageId: 'a' }, { pageId: 'd' }, { pageId: 'e' }];
  const m = core.mergeQueue(list, 1, fresh);
  assert.deepEqual(m.list.map((l) => l.pageId), ['a', 'b', 'd', 'e']);
  assert.equal(m.idx, 1);
  // The lead on screen takes the fresh copy's data when it is there.
  const m2 = core.mergeQueue(list, 1, [{ pageId: 'b', notes: 'new note' }]);
  assert.equal(m2.list[1].notes, 'new note');
  // At the end of the list, new leads appear ahead.
  const m3 = core.mergeQueue(list, 4, [{ pageId: 'z' }]);
  assert.deepEqual(m3.list.map((l) => l.pageId), ['a', 'b', 'c', 'd', 'z']);
  assert.equal(m3.idx, 4);
});

// ---------------------------------------------------------------------------
// Calendar and alert
// ---------------------------------------------------------------------------

test('a picked time makes a 15-minute event; no time makes an all-day one', () => {
  const p = plan({ outcome: 'Call back', followUp: '2027-01-05', followUpTime: '14:30', notes: 'wants pricing' });
  const ev = rules.calendarEvent({ lead, plan: p, tz: 'America/Denver', rep: 'Trevor' });
  assert.equal(ev.summary, 'Call back: Smith Diesel (Bob) · (801) 555-1234');
  assert.deepEqual(ev.start, { dateTime: '2027-01-05T14:30:00', timeZone: 'America/Denver' });
  assert.deepEqual(ev.end, { dateTime: '2027-01-05T14:45:00', timeZone: 'America/Denver' });
  assert.match(ev.description, /Owner: Bob/);
  assert.match(ev.description, /Status: Call back/);
  assert.match(ev.description, /Notes: wants pricing/);
  assert.match(ev.description, /Earlier notes:\nDec 20: No answer/);
  assert.match(ev.description, /Lead: https:\/\/www\.notion\.so\/x/);
  // Nobody is ever invited.
  assert.equal('attendees' in ev, false);

  const allDay = rules.calendarEvent({ lead, plan: plan({ outcome: 'Call back', followUp: '2027-01-05' }), tz: 'America/Denver' });
  assert.deepEqual(allDay.start, { date: '2027-01-05' });
  assert.deepEqual(allDay.end, { date: '2027-01-06' });

  const late = rules.calendarEvent({ lead, plan: plan({ outcome: 'Call back', followUp: '2027-01-05', followUpTime: '23:50' }), tz: 'America/Denver' });
  assert.deepEqual(late.end, { dateTime: '2027-01-06T00:05:00', timeZone: 'America/Denver' });

  const noOwner = rules.calendarEvent({ lead: { ...lead, owner: '' }, plan: p, tz: 'America/Denver' });
  assert.equal(noOwner.summary, 'Call back: Smith Diesel · (801) 555-1234');
});

test('the alert to Danny carries what he needs and no link', () => {
  const p = plan({ outcome: 'Interested', notes: 'runs 3 trucks' });
  const text = rules.alertText({ lead: { ...lead, city: 'Ogden', state: 'UT' }, plan: p, rep: 'Trevor' });
  assert.match(text, /Interested \(from Trevor\)/);
  assert.match(text, /Smith Diesel – Ogden, UT/);
  assert.match(text, /Owner: Bob/);
  assert.match(text, /\(801\) 555-1234/);
  assert.match(text, /runs 3 trucks/);
  assert.doesNotMatch(text, /https?:|notion\.so|www\./i);
});

// ---------------------------------------------------------------------------
// Notion shapes
// ---------------------------------------------------------------------------

const page = {
  id: 'abc', url: 'https://www.notion.so/abc', last_edited_time: '2026-12-30T10:00:00.000Z',
  properties: {
    Business: { type: 'title', title: [{ plain_text: 'Smith ' }, { plain_text: 'Diesel' }] },
    Owner: { type: 'rich_text', rich_text: [{ plain_text: 'Bob' }] },
    Phone: { type: 'phone_number', phone_number: '801-555-1234' },
    City: { type: 'rich_text', rich_text: [] },
    State: { type: 'select', select: { name: 'UT' } },
    Email: { type: 'email', email: null },
    Website: { type: 'url', url: 'smithdiesel.com' },
    'Call Status': { type: 'status', status: { name: 'Call back' } },
    'Call Notes': { type: 'rich_text', rich_text: [{ plain_text: 'a' }, { plain_text: 'b' }] },
    'Last Called': { type: 'date', date: { start: '2026-12-29' } },
    'Follow-up date': { type: 'date', date: null },
    'Assigned To': { type: 'select', select: { name: 'Trevor' } },
    'Best first call': { type: 'checkbox', checkbox: true },
    Mobile: { type: 'checkbox', checkbox: false },
  },
};

test('a Notion page reads as a lead', () => {
  const l = notion.leadFromPage(page);
  assert.equal(l.business, 'Smith Diesel');
  assert.equal(l.owner, 'Bob');
  assert.equal(l.phone, '801-555-1234');
  assert.equal(l.city, '');
  assert.equal(l.state, 'UT');
  assert.equal(l.status, 'Call back');
  assert.equal(l.notes, 'ab');
  assert.equal(l.lastCalled, '2026-12-29');
  assert.equal(l.followUp, null);
  assert.equal(l.assignedTo, 'Trevor');
  assert.equal(l.best, true);
  assert.equal(l.mobile, false);
  assert.equal(l.website, 'https://smithdiesel.com');
});

test('only http(s) websites reach the screen', () => {
  const bad = notion.leadFromPage({ ...page, properties: { ...page.properties, Website: { type: 'url', url: 'javascript:alert(1)' } } });
  assert.equal(bad.website, '');
});

test('the save patch uses each column\'s real type, and clears a follow-up with null', () => {
  const types = notion.typesOf({ properties: page.properties });
  const p = plan({ outcome: 'Not interested' });
  const patch = notion.savePatch(p, types);
  assert.deepEqual(patch['Call Status'], { status: { name: 'Not interested' } });
  assert.deepEqual(patch['Last Called'], { date: { start: TODAY } });
  assert.deepEqual(patch['Follow-up date'], { date: null });
  assert.equal(patch['Call Notes'].rich_text.map((r) => r.text.content).join(''), p.notes);

  // As a select, the same status goes under `select`.
  const asSelect = notion.savePatch(p, { ...types, 'Call Status': 'select' });
  assert.deepEqual(asSelect['Call Status'], { select: { name: 'Not interested' } });

  // A follow-up that is neither set nor cleared is left alone entirely.
  const noTouch = notion.savePatch({ ...plan({ outcome: 'No answer' }), followUp: null, clearFollowUp: false }, types);
  assert.equal('Follow-up date' in noTouch, false);
});

test('long notes split into 2,000-character pieces and keep the newest when over the cap', () => {
  const chunks = notion.richText('x'.repeat(4500));
  assert.deepEqual(chunks.map((c) => c.text.content.length), [2000, 2000, 500]);
  const huge = notion.richText('old' + 'y'.repeat(200_000) + 'NEWEST');
  assert.equal(huge.length, 100);
  assert.ok(huge.at(-1).text.content.endsWith('NEWEST'));
  assert.deepEqual(notion.richText(''), []);
});

test('filters on a choice column match its type', () => {
  assert.deepEqual(notion.choiceFilter('Call Status', 'status', { equals: 'X' }), { property: 'Call Status', status: { equals: 'X' } });
  assert.deepEqual(notion.choiceFilter('State', 'select', { equals: 'UT' }), { property: 'State', select: { equals: 'UT' } });
  assert.deepEqual(notion.choiceFilter('Assigned To', undefined, { is_empty: true }), { property: 'Assigned To', select: { is_empty: true } });
});

// ---------------------------------------------------------------------------
// The store's Save & next
// ---------------------------------------------------------------------------

/** Answer every fetch with this, and keep the requests made. */
function serve(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    calls.push({ url, body });
    const [status, data] = handler(body);
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
  return calls;
}

function onLead() {
  store.state.me = { name: 'Trevor', role: 'rep', dailyGoal: 20 };
  store.state.tab = 'new';
  store.state.idx = 0;
  store.state.loaded = true;
  store.state.queues = { new: [{ pageId: 'p1', business: 'Smith Diesel' }, { pageId: 'p2', business: 'Next' }], fu: [] };
  store.state.todayCount = 3;
  store.state.countAdjust = 0;
  store.state.canUndo = false;
  store.resetForm();
  store.state.form.notes = 'talked to Bob';
  store.pick('Interested');
}

test('a failed save keeps the lead, the notes and the outcome on screen', async () => {
  onLead();
  serve(() => [502, { error: 'Notion said: nope' }]);
  await store.save();
  assert.equal(store.current().pageId, 'p1');
  assert.equal(store.state.form.notes, 'talked to Bob');
  assert.equal(store.state.picked, 'Interested');
  assert.equal(store.state.msg.err, true);
  assert.match(store.state.msg.text, /nope/);
  assert.equal(store.callsToday(), 3);
});

test('a dropped connection says the save may have gone through', async () => {
  onLead();
  globalThis.fetch = async () => { throw new TypeError('network'); };
  await store.save();
  assert.equal(store.current().pageId, 'p1');
  assert.match(store.state.msg.text, /may have saved/);
});

test('a good save confirms what landed, counts it, and moves to the next lead with a clean form', async () => {
  onLead();
  store.state.form.followUp = '2027-01-02';
  store.state.form.followUpTime = '15:30';
  const calls = serve(() => [200, {
    ok: true,
    saved: { business: 'Smith Diesel', status: 'Interested', outcome: 'Interested', followUp: '2027-01-02', followUpTime: '15:30' },
    calendar: { ok: true }, alert: { ok: true }, todayCount: 4,
  }]);
  await store.save();
  const { attemptId, ...sent } = calls[0].body;
  assert.match(attemptId, /^[\w-]{8,64}$/, 'the server accepts this attempt id');
  assert.deepEqual(sent, {
    action: 'save', pageId: 'p1', outcome: 'Interested', notes: 'talked to Bob', followUp: '2027-01-02', followUpTime: '15:30',
  });
  assert.equal(store.state.msg.where, 'top');
  assert.equal(store.current().pageId, 'p2');
  assert.equal(store.state.form.notes, '');
  assert.equal(store.state.picked, null);
  assert.equal(store.callsToday(), 4);
  assert.equal(store.state.msg.err, false);
  assert.match(store.state.msg.text, /Saved: Smith Diesel → Interested, follow up Jan 2 at 3:30 PM\. Added to Google Calendar\. Danny has been told\./);

  store.undoCount();
  assert.equal(store.callsToday(), 3);
  store.undoCount();
  assert.equal(store.callsToday(), 3, 'undo only takes back the last count, once');
});

test('a calendar that failed is said out loud, not buried', () => {
  const m = core.savedMessage({ saved: { business: 'X', status: 'Call back', followUp: '2027-01-02' }, calendar: { ok: false, error: 'Couldn\'t add it to Google Calendar (x). Add it by hand.' } });
  assert.equal(m.err, true);
  assert.match(m.text, /Add it by hand/);
});

test('skip moves on without saving; tapping an outcome twice clears it', () => {
  onLead();
  const calls = serve(() => [200, {}]);
  store.pick('Interested');
  assert.equal(store.state.picked, null);
  store.skip();
  assert.equal(store.current().pageId, 'p2');
  assert.equal(calls.length, 0);
});

test('an extension is not dialled as part of the number', () => {
  assert.equal(core.telHref('801-555-1234 x12'), 'tel:8015551234');
  assert.equal(core.telHref('(801) 555-1234 ext. 4'), 'tel:8015551234');
  assert.equal(core.telHref('+1 801 555 1234'), 'tel:+18015551234');
});

test('"already saved" moves on instead of leaving the lead stuck', async () => {
  onLead();
  serve(() => [409, { error: 'That call was already saved a moment ago.' }]);
  assert.equal(await store.save(), 'saved');
  assert.equal(store.current().pageId, 'p2');
  assert.equal(store.state.msg.err, false);
});

test('a refresh that left before a save cannot bring the saved lead back', async () => {
  onLead();
  serve((b) => (b.action === 'save'
    ? [200, { ok: true, saved: { business: 'Smith Diesel', status: 'Interested' }, todayCount: 4 }]
    : [200, { new: [{ pageId: 'p1', business: 'Smith Diesel' }, { pageId: 'p2' }, { pageId: 'p3' }], followUps: [], today: store.state.today }]));
  await store.save();
  await store.loadQueue({ background: true });
  assert.deepEqual(store.state.queues.new.map((l) => l.pageId), ['p2', 'p3']);
});

test('reloading with a lead on screen keeps the notes being typed', async () => {
  onLead();
  serve(() => [200, { new: [{ pageId: 'p1' }, { pageId: 'p2' }], followUps: [], today: store.state.today }]);
  await store.loadQueue({ force: true, background: true });
  assert.equal(store.current().pageId, 'p1');
  assert.equal(store.state.form.notes, 'talked to Bob');
});

test('an undo from yesterday does not carry into today', async () => {
  onLead();
  store.state.canUndo = true;
  store.undoCount();
  assert.equal(store.callsToday(), 2);
  serve(() => [200, { new: [], followUps: [], today: '2099-01-01', todayCount: 0 }]);
  await store.loadQueue({ background: true });
  assert.equal(store.state.countAdjust, 0);
  assert.equal(store.callsToday(), 0);
});

test('a retry of one save sends the same attempt id; the next lead gets a new one', async () => {
  onLead();
  const calls = serve(() => [0, { error: 'No answer.' }]);
  globalThis.fetch = async (url, opts) => { calls.push({ body: JSON.parse(opts.body) }); throw new TypeError('network'); };
  await store.save();
  await store.save();
  assert.equal(calls[0].body.attemptId, calls[1].body.attemptId);
  const ok = serve(() => [200, { ok: true, saved: { business: 'Smith Diesel', status: 'Interested' }, todayCount: 4 }]);
  await store.save();
  assert.equal(ok[0].body.attemptId, calls[0].body.attemptId);
  store.pick('Interested');
  await store.save();
  assert.equal(ok[1].body.pageId, 'p2');
  assert.notEqual(ok[1].body.attemptId, ok[0].body.attemptId);
});

test('a save that worked but whose calendar failed still shows at the top', async () => {
  onLead();
  serve(() => [200, { ok: true, saved: { business: 'Smith Diesel', status: 'Call back', followUp: '2027-01-02' }, calendar: { ok: false, error: 'Calendar said no. Add it by hand.' }, todayCount: 4 }]);
  assert.equal(await store.save(), 'saved');
  assert.equal(store.state.msg.err, true);
  assert.equal(store.state.msg.where, 'top');
});

test('a failed save shows its reason by the button, not at the top', async () => {
  onLead();
  serve(() => [502, { error: 'Notion said: nope' }]);
  await store.save();
  assert.notEqual(store.state.msg.where, 'top');
});

test('a follow-up date in the past is refused', () => {
  const r = rules.planSave({ input: { outcome: 'Call back', followUp: '2026-12-30' }, lead: { notes: '' }, today: '2026-12-31', rep: 'Trevor' });
  assert.match(r.error, /already passed/);
  const ok = rules.planSave({ input: { outcome: 'Call back', followUp: '2026-12-31' }, lead: { notes: '' }, today: '2026-12-31', rep: 'Trevor' });
  assert.equal(ok.error, undefined);
});

test('a queue reply for the last person is dropped after a sign-out', async () => {
  onLead();
  let answer;
  globalThis.fetch = (url, opts) => new Promise((res) => { answer = () => res({ ok: true, status: 200, json: async () => ({ new: [{ pageId: 'old' }], followUps: [], today: store.state.today }) }); });
  const pending = store.loadQueue({ force: true });
  while (!answer) await new Promise((r) => setTimeout(r, 0));
  store.signOut();
  assert.equal(store.state.loading, false, 'the next rep can load straight away');
  answer();
  await pending;
  assert.deepEqual(store.state.queues.new, []);
  assert.equal(store.state.loaded, false);
});

test('signing out leaves nothing of the last rep on screen', () => {
  onLead();
  store.signOut();
  assert.equal(store.state.queues.new.length, 0);
  assert.equal(store.state.me, null);
  assert.equal(store.state.form.notes, '');
  assert.equal(store.state.msg.text, '');
});

test('signing out clears the Undo adjustment for the next person on the phone', () => {
  onLead();
  store.state.countAdjust = -2;
  localStorage.setItem('qt_sales_adjust_v2', JSON.stringify({ date: store.state.today, n: -2 }));
  store.signOut();
  assert.equal(store.state.countAdjust, 0);
  assert.equal(localStorage.getItem('qt_sales_adjust_v2'), null);
});
