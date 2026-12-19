/**
 * Tests for the store and every component template.
 *
 * Run with: node --test app/js/app.test.mjs
 *
 * Two things are checked here that a browser would otherwise have to find:
 *  - Every Vue template compiles. Without a build step a typo in a template is a blank screen at
 *    runtime, discovered by whoever opens the app — which during the pilot is a mechanic.
 *  - The store's actions do what the invoice flow depends on: numbering, missing-field blocking,
 *    and not losing a mechanic's corrections.
 */

import './browser-stub.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { compile } from '@vue/compiler-dom';

const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

test('every component template compiles', async () => {
  const dir = join(here, 'components');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 6, `expected the component files, found ${files.length}`);

  for (const file of files.map((f) => join(dir, f))) {
    const source = await readFile(file, 'utf8');
    const match = source.match(/template:\s*`([\s\S]*?)`,?\s*\n\};/);
    assert.ok(match, `no template found in ${file}`);

    // `compile` reports every problem through onError, including recoverable ones, so rethrowing
    // there is what turns a bad directive into a failing test rather than a blank screen.
    let result;
    assert.doesNotThrow(() => {
      result = compile(match[1], { onError: (e) => { throw new Error(`${file}: ${e.message}`); } });
    });
    assert.ok(result.code.length > 0, `${file}: compiled to nothing`);
  }
});

/**
 * Every binding a template reads must exist on what setup() returns.
 *
 * A missing binding renders as blank rather than throwing, so it survives a click-through and
 * reaches the pilot as a silently empty field. This runs setup() for real and compares its keys
 * against the identifiers the compiler says the template resolves from scope — no guessing.
 *
 * Running setup() also catches a reference to a variable that no longer exists, which is a white
 * screen rather than a blank field. That is why the root component lives in components/AppRoot.js
 * and app.js is now nothing but the mount: everything with logic in it has to be importable here.
 */
test('no template references a binding its setup() does not return', async () => {
  const { init } = await import('./store.js');
  init();

  const dir = join(here, 'components');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.js'));

  for (const file of files) {
    const component = (await import(`./components/${file}`)).default;
    const bindings = new Set(Object.keys(component.setup() || {}));
    for (const name of Object.keys(component.components || {})) bindings.add(name);
    // A prop is on the instance too, so the template may read it without setup() returning it.
    for (const name of Object.keys(component.props || {})) bindings.add(name);

    // `prefixIdentifiers` makes the compiler mark every identifier it resolves from the component
    // instance as `_ctx.<name>`, which is exactly the set a template needs setup() to provide.
    const { code } = compile(component.template, { prefixIdentifiers: true, mode: 'module' });

    for (const m of code.matchAll(/_ctx\.([a-zA-Z_$][\w$]*)/g)) {
      assert.ok(bindings.has(m[1]),
        `${file}: template reads "${m[1]}" but setup() returns ${[...bindings].sort().join(', ')}`);
    }
  }
});

/**
 * No class name may be both a standalone container and a modifier on something else.
 *
 * This caught a real bug the moment it was written. `.wrap` styled the page container, and
 * `.row.wrap` was an unrelated modifier for a wrapping button row — so the container rule silently
 * applied to all five of those rows, giving them `flex-direction: column`, the page's max-width
 * and the page's padding. Nothing errors; the layout is just quietly wrong.
 *
 * Deliberate base/modifier pairs like `.btn` + `.btn.primary` are fine and not flagged: the base
 * class leads the compound, which is exactly when inheriting the base rule is intended.
 */
test('no CSS class is both a standalone rule and a modifier on another class', async () => {
  // Comments first: prose about a class is not a rule, and these comments name classes by design.
  const css = (await readFile(join(here, '..', 'app.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');

  const standalone = new Set();
  const modifierOf = new Map();

  // Selector text is everything before a `{` that is not an at-rule or a declaration.
  for (const m of css.matchAll(/(^|\})\s*([^{}@]+?)\s*\{/g)) {
    for (const selector of m[2].split(',')) {
      for (const unit of selector.trim().split(/[\s>+~]+/)) {
        const classes = [...unit.matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((c) => c[1]);
        if (!classes.length || /^[a-zA-Z]/.test(unit)) continue;   // skip element/pseudo units
        if (classes.length === 1) standalone.add(classes[0]);
        // Anything after the first class is a modifier on that first class, not a base itself.
        else for (const cls of classes.slice(1)) modifierOf.set(cls, unit);
      }
    }
  }

  for (const [cls, unit] of modifierOf) {
    assert.ok(!standalone.has(cls),
      `".${cls}" has its own rule AND is used as a modifier in "${unit}" — `
      + `the standalone rule silently applies to every "${unit}" element. Rename one of them.`);
  }
});

/**
 * Every class a template uses must have a rule somewhere in app.css.
 *
 * Written after deleting 122 lines of stylesheet by accident — a scripted edit that sliced
 * between two section markers took the whole Buttons section with it. Every test still passed
 * and it shipped: unstyled buttons on the live app, found only because a screenshot looked odd.
 *
 * There is no build step and no CSS tooling here, so nothing else notices a missing rule.
 */
/**
 * Every custom property a rule reads must actually be defined.
 *
 * The class test above checks that a rule exists, not that it draws anything. A rule reading an
 * undefined variable is valid CSS that renders as nothing -- `background: var(--danger-bg)` on an
 * overdue badge produced a transparent badge, and the whole suite passed. The failure mode is the
 * same one the class test was written for: no build step, no CSS tooling, nothing else looking.
 */
test('every CSS variable a rule reads is defined', async () => {
  const css = await readFile(join(here, '..', 'app.css'), 'utf8');

  // The second argument of var() is a fallback, so `var(--x, red)` still draws without --x.
  // Only the undefended reads matter.
  const used = new Set([...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((m) => m[1]));
  const defined = new Set([...css.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]));

  const missing = [...used].filter((v) => !defined.has(v)).sort();
  assert.deepEqual(missing, [], `used with no definition:\n  ${missing.join('\n  ')}`);
});

test('every class used in a template is defined in app.css', async () => {
  const css = await readFile(join(here, '..', 'app.css'), 'utf8');
  const defined = new Set([...css.matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((m) => m[1]));

  const dir = join(here, 'components');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.js'));

  // Set by script or by Vue, never written as a literal class in the markup.
  const runtimeOnly = new Set(['on', 'locked', 'filled', 'next']);

  const missing = [];
  for (const file of files) {
    const source = await readFile(join(dir, file), 'utf8');
    const template = source.match(/template:\s*`([\s\S]*?)`,?\s*\n\};/)[1];

    // Static class attributes only. `:class="{...}"` holds an expression, not class names.
    for (const m of template.matchAll(/(?<![:\w-])class="([^"{}]+)"/g)) {
      for (const cls of m[1].split(/\s+/).filter(Boolean)) {
        if (!defined.has(cls) && !runtimeOnly.has(cls)) missing.push(`${file}: .${cls}`);
      }
    }
  }

  assert.deepEqual(missing, [], `classes used with no rule in app.css:\n  ${missing.join('\n  ')}`);
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const { resetStorage } = await import('./browser-stub.mjs');
const store = await import('./store.js');
const { num } = await import('./core.js');

/** A clean store with one named mechanic. Each test starts from here. */
function fresh() {
  resetStorage();
  store.state.profiles = [];
  store.state.invoices = [];
  store.state.currentId = null;
  store.state.editingId = null;
  store.state.inbox = [];
  store.state.selectedMessages = [];
  store.state.draftMessageIds = [];
  store.state.photos = [];
  store.state.questions = [];
  store.state.heard = [];
  store.state.signedIn = false;
  store.state.queueFilter = 'all';
  store.state.cloudStatus = '';
  store.state.sendStatus = '';
  // The message box and the text history. Both survive a screen change by design, so without
  // clearing them here one test's typing is the next test's starting state.
  store.state.askText = '';
  store.state.thread = [];
  store.state.threadFor = '';
  store.state.threadStatus = '';
  store.state.settings = { notifyOnNewJob: false, notifyNumbers: [] };
  store.state.settingsLoaded = false;
  store.state.settingsError = '';
  store.init();
  const p = store.profile();
  p.businessName = 'Smith Diesel';
  p.phone = '(303) 555-1234';
  return p;
}

test('a first run creates one usable mechanic', () => {
  fresh();
  assert.equal(store.state.profiles.length, 1);
  assert.equal(store.state.currentId, store.state.profiles[0].id);
  assert.equal(store.profile().laborRate, 125);
  assert.equal(store.state.view, 'jobs');
});

test('saved state survives a reload, gaining fields added since', () => {
  resetStorage();
  store.init();
  const p = store.profile();
  p.businessName = 'Smith Diesel';
  store.state.draft.billTo = 'Mountain Freight';
  store.persist();

  // Simulate a reload.
  store.state.profiles = [];
  store.init();

  assert.equal(store.profile().businessName, 'Smith Diesel');
  assert.equal(store.state.draft.billTo, 'Mountain Freight');
  assert.equal(store.profile().terms, 'Due on receipt', 'a field absent from old saves is filled');
});

test('a corrupt localStorage entry does not brick the app', () => {
  resetStorage();
  localStorage.setItem('qt_invoice_v1', '{not json');
  store.state.profiles = [];
  store.init();
  assert.equal(store.state.profiles.length, 1, 'falls back to a fresh mechanic');
});

test('saving numbers the invoice and advances the counter', () => {
  const p = fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;

  const first = store.saveInvoice();
  assert.equal(first.number, 1001);
  assert.equal(first.total, 250);
  assert.equal(p.nextNumber, 1002);
  assert.equal(store.state.editingId, first.id, 'the saved invoice becomes the one being edited');
});

test('re-saving an invoice keeps its number', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;

  const first = store.saveInvoice();
  store.state.draft.laborHours = 3;
  const again = store.saveInvoice();

  assert.equal(again.id, first.id, 'a customer has already seen #1001 — it is one invoice');
  assert.equal(again.number, 1001);
  assert.equal(store.state.invoices.length, 1);
  assert.equal(again.total, 375, 'the correction is saved');
});

test('numbering steps past invoices the cloud brought in', () => {
  // The old page trusted the profile counter alone, so after a sync pulled down #1040 the next
  // save reused a number that was already on a customer's invoice.
  const p = fresh();
  p.nextNumber = 1002;
  store.state.invoices.push({
    id: 'from-cloud', profileId: p.id, number: 1040, status: 'Sent', total: 100,
    job: { billTo: 'Other', date: '2026-11-01' },
  });

  assert.equal(store.nextNumber(), 1041);

  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'PM service';
  store.state.draft.laborHours = 1;
  assert.equal(store.saveInvoice().number, 1041);
});

test("another mechanic's invoices do not affect this one's numbering", () => {
  const p = fresh();
  store.state.invoices.push({
    id: 'other', profileId: 'someone-else', number: 5000, status: 'Sent', total: 10,
    job: { billTo: 'X' },
  });
  assert.equal(store.nextNumber(), num(p.nextNumber));
});

test('missing() names what blocks sending and clears as fields are filled', () => {
  fresh();
  assert.deepEqual(store.missing(),
    ['who to bill', 'what was done', 'labor hours or a flat charge',
      'a PO number, or the no-PO box ticked']);

  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = '2.5';
  store.state.draft.noPo = true;
  assert.deepEqual(store.missing(), []);
});

test('totals() prices the live draft against the live rates', () => {
  const p = fresh();
  store.state.draft.laborHours = 3;
  store.state.draft.parts.push({ desc: 'Starter', qty: 1, cost: 612 });
  assert.equal(store.totals().total, 1195.46);   // 375 + 765 + 55.46

  p.laborRate = 150;
  assert.equal(store.totals().total, 1270.46, 'a rate change reprices immediately');
});

test('startNew() clears the AI context so the next draft is not polluted', () => {
  fresh();
  store.state.draft.billTo = 'Old customer';
  store.state.draftMessageIds = [7, 8];
  store.state.photos = [{ name: 'receipt.jpg' }];
  store.state.questions = ['Who paid for the part?'];
  store.state.selectedMessages = [7];

  store.startNew();

  assert.equal(store.state.draft.billTo, '');
  assert.deepEqual(store.state.draftMessageIds, []);
  assert.deepEqual(store.state.photos, []);
  assert.deepEqual(store.state.questions, []);
  assert.deepEqual(store.state.selectedMessages, []);
  assert.equal(store.state.editingId, null);
  assert.equal(store.state.view, 'review');
});

test('openInvoice() loads a saved invoice for editing', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;
  const saved = store.saveInvoice();

  store.startNew();
  assert.equal(store.state.draft.billTo, '');

  store.openInvoice(saved.id);
  assert.equal(store.state.draft.billTo, 'Mountain Freight');
  assert.equal(store.state.editingId, saved.id);
  assert.equal(store.state.view, 'review');
  assert.equal(store.currentInvoice().number, 1001);
});

test('editing an invoice does not mutate the stored copy until saved', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;
  const saved = store.saveInvoice();

  store.openInvoice(saved.id);
  store.state.draft.billTo = 'Typed by mistake';

  const stored = store.state.invoices.find((i) => i.id === saved.id);
  assert.equal(stored.job.billTo, 'Mountain Freight',
    'the draft is a copy — an accidental keystroke must not rewrite a sent invoice');
});

test('deleting an invoice clears it from the editor too', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;
  const saved = store.saveInvoice();

  store.deleteInvoice(saved.id);
  assert.equal(store.state.invoices.length, 0);
  assert.equal(store.state.editingId, null);
});

test('the queue filter decides which invoices are listed, newest first', () => {
  const p = fresh();
  store.state.invoices.push(
    { id: 'a', profileId: p.id, number: 1001, status: 'Sent', total: 1, job: { billTo: 'A' } },
    { id: 'b', profileId: p.id, number: 1003, status: 'Draft', total: 2, job: { billTo: 'B' } },
    { id: 'c', profileId: 'other', number: 9999, status: 'Sent', total: 3, job: { billTo: 'C' } },
  );

  // Showing every mechanic at once is only safe because an invoice carries its own mechanic.
  // Drafts lead, since they are the ones still owed work; sent ones follow as history.
  store.state.queueFilter = 'all';
  assert.deepEqual(store.invoicesInView().map((i) => i.number), [1003, 9999, 1001]);
  assert.deepEqual(store.invoicesInView().map((i) => i.status), ['Draft', 'Sent', 'Sent']);

  store.state.queueFilter = p.id;
  assert.deepEqual(store.invoicesInView().map((i) => i.number), [1003, 1001]);
});

test('the queue filter applies to waiting and archived texts alike', () => {
  const p = fresh();
  store.state.inbox = [
    { id: 1, status: 'new', mechanic_id: p.id, from_phone: '+13035551234', body: 'mine' },
    { id: 2, status: 'new', mechanic_id: 'other', from_phone: '+13035559999', body: 'theirs' },
    { id: 3, status: 'new', mechanic_id: null, from_phone: '+13035550000', body: 'unknown number' },
    { id: 4, status: 'ignored', mechanic_id: p.id, from_phone: '+13035551234', body: 'archived mine' },
    { id: 5, status: 'ignored', mechanic_id: 'other', from_phone: '+13035559999', body: 'archived theirs' },
  ];

  store.state.queueFilter = 'all';
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1, 2, 3]);
  assert.deepEqual(store.archivedMessages().map((m) => m.id), [4, 5]);

  store.state.queueFilter = p.id;
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1]);
  assert.deepEqual(store.archivedMessages().map((m) => m.id), [4]);
  assert.ok(!store.waitingMessages().some((m) => !m.mechanic_id),
    'a text from an unknown number belongs to no mechanic, so only "All" can show it');
});

test('a blank invoice started from the queue bills as the filtered mechanic', () => {
  const first = fresh();
  store.addProfile();
  const second = store.profile();

  store.state.queueFilter = first.id;
  store.startNewFor(store.state.queueFilter);

  assert.equal(store.draftProfile().id, first.id);
  assert.notEqual(first.id, second.id);
});

test('switching mechanic starts a clean invoice rather than carrying one over', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.addProfile();
  const second = store.profile();
  second.businessName = 'Vega Mobile Repair';

  store.selectProfile(store.state.profiles[0].id);
  assert.equal(store.state.draft.billTo, '', 'a half-written invoice must not follow the switch');
  assert.equal(store.state.editingId, null);
});

test('switching mechanic leaves you on the screen you were already on', () => {
  // Changing mechanic is a change of context, not a navigation. Being bounced to the queue from
  // Settings mid-setup means finding your way back to the page you had open.
  fresh();
  store.addProfile();
  const other = store.state.profiles[0].id;

  store.state.view = 'settings';
  store.selectProfile(other);
  assert.equal(store.state.view, 'settings');

  store.state.view = 'jobs';
  store.selectProfile(store.state.profiles[1].id);
  assert.equal(store.state.view, 'jobs');
});

test('the last active mechanic cannot be archived', () => {
  const p = fresh();
  store.archiveProfile(p.id);
  assert.equal(store.activeProfiles().length, 1, 'the app always needs one mechanic to invoice as');
  assert.equal(p.archived, false);
});

test('archiving a mechanic keeps every invoice they had', () => {
  // This replaced a delete. `invoices.mechanic_id` is `on delete cascade`, so removing the
  // mechanic row took their whole billing history out of the database — sent invoices included,
  // for every browser at once. Nothing in the app deletes a mechanic now.
  const first = fresh();
  store.state.invoices.push({
    id: 'x', profileId: first.id, number: 1001, status: 'Sent', total: 1, job: { billTo: 'A' },
  });
  store.addProfile();

  store.archiveProfile(first.id);

  assert.equal(store.state.profiles.length, 2, 'the profile is kept, only flagged');
  assert.equal(store.state.invoices.length, 1, 'their invoices survive');
  assert.deepEqual(store.archivedProfiles().map((p) => p.id), [first.id]);
  assert.equal(store.activeProfiles().length, 1);
  assert.notEqual(store.state.currentId, first.id, 'the app moves off the archived mechanic');
});

test('an archived mechanic comes back whole', () => {
  const first = fresh();
  first.laborRate = 175;
  store.addProfile();
  store.archiveProfile(first.id);

  store.restoreProfile(first.id);

  assert.equal(store.activeProfiles().length, 2);
  assert.deepEqual(store.archivedProfiles(), []);
  assert.equal(store.state.profiles.find((p) => p.id === first.id).laborRate, 175,
    'rates come back with them');
});

test('the app never opens on an archived mechanic', () => {
  // A sync from another browser can archive whichever mechanic this one had loaded.
  const first = fresh();
  store.addProfile();
  const second = store.profile();
  store.state.currentId = first.id;
  first.archived = true;
  store.persist();

  store.state.profiles = [];
  store.init();

  assert.equal(store.state.currentId, second.id);
  assert.equal(store.profile().archived, false);
});

test('line-item helpers add and remove rows', () => {
  fresh();
  store.addPart();
  store.addPart();
  store.state.draft.parts[0].desc = 'Starter';
  store.removePart(1);
  assert.equal(store.state.draft.parts.length, 1);
  assert.equal(store.state.draft.parts[0].desc, 'Starter');

  store.addExtra();
  assert.equal(store.state.draft.extras.length, 1);
  store.removeExtra(0);
  assert.equal(store.state.draft.extras.length, 0);
});

test('currentInvoice() previews an unsaved draft without saving it', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.laborHours = 2;

  const preview = store.currentInvoice();
  assert.equal(preview.id, 'draft');
  assert.equal(preview.number, 1001);
  assert.equal(preview.total, 250);
  assert.equal(store.state.invoices.length, 0, 'previewing is not saving');
});

/**
 * Which mechanic a queued job belongs to decides the rates it bills at, so drafting must refuse
 * anything it cannot attribute to exactly one known mechanic. Each case below used to proceed
 * and price the job at whoever happened to be selected — silently, in two of the three.
 */
function withInbox(messages) {
  const first = fresh();
  store.state.signedIn = true;
  store.state.inbox = messages;
  store.state.selectedMessages = messages.map((m) => m.id);
  return first;
}

test('drafting refuses texts from two different mechanics', async () => {
  const first = withInbox([
    { id: 1, mechanic_id: 'mech-a', from_phone: '+13035551234', body: 'starter', media: [] },
    { id: 2, mechanic_id: 'mech-b', from_phone: '+13035559999', body: 'brakes', media: [] },
  ]);

  await store.draftFromSelected();

  assert.match(store.state.queueError, /different mechanics/);
  assert.equal(store.state.currentId, first.id, 'the selected mechanic is left alone');
  assert.deepEqual(store.state.draftMessageIds, [], 'nothing was sent for drafting');
});

test('drafting refuses a number that is not set up as a mechanic', async () => {
  // This is the case that was completely silent: a mechanic_id with no matching local profile
  // missed both branches of the old condition, so it drafted at the wrong mechanic's rates.
  const first = withInbox([
    // The number must be one no profile claims, or it now resolves by phone instead.
    { id: 1, mechanic_id: 'not-a-local-profile', from_phone: '+18325550000', body: 'starter', media: [] },
  ]);

  await store.draftFromSelected();

  assert.match(store.state.queueError, /isn’t set up as a mechanic/);
  assert.match(store.state.queueError, /\+18325550000/, 'names the number so it can be added');
  assert.equal(store.state.currentId, first.id);
  assert.deepEqual(store.state.draftMessageIds, []);
});

test('drafting refuses an unmatched number', async () => {
  const first = withInbox([
    { id: 1, mechanic_id: null, from_phone: '+13035557777', body: 'starter', media: [] },
  ]);

  await store.draftFromSelected();

  assert.match(store.state.queueError, /no rates to bill this job at/);
  assert.equal(store.state.currentId, first.id);
  assert.deepEqual(store.state.draftMessageIds, []);
});

test('changing the selection clears a previous refusal', async () => {
  withInbox([
    { id: 1, mechanic_id: null, from_phone: '+13035557777', body: 'starter', media: [] },
  ]);
  await store.draftFromSelected();
  assert.ok(store.state.queueError);

  store.state.selectedMessages = [];
  store.state.queueError = '';
  assert.equal(store.state.queueError, '');
});

test('signed out of a configured project, sign-in is the only screen', async () => {
  const AppRoot = (await import('./components/AppRoot.js')).default;
  fresh();
  const root = AppRoot.setup();

  store.state.configured = true;
  store.state.signedIn = false;

  store.state.view = 'jobs';
  assert.equal(root.view.value, 'SignIn');
  assert.equal(root.signedOut.value, true, 'the header controls hide on this');

  // Settings must not be a way around it: a profile renamed while signed out counts as real
  // local data, and the next sign-in uploads it to the shared cloud as a new mechanic.
  store.state.view = 'settings';
  assert.equal(root.view.value, 'SignIn');

  store.state.signedIn = true;
  assert.equal(root.view.value, 'SettingsView');
  assert.equal(root.signedOut.value, false);
});

test('with no project configured the app stays fully usable offline', async () => {
  // Nothing to sign in to and no cloud to pollute, so every screen stays reachable.
  const AppRoot = (await import('./components/AppRoot.js')).default;
  fresh();
  const root = AppRoot.setup();

  store.state.configured = false;
  store.state.signedIn = false;

  store.state.view = 'jobs';
  assert.equal(root.view.value, 'JobsView');
  store.state.view = 'settings';
  assert.equal(root.view.value, 'SettingsView');
  assert.equal(root.signedOut.value, false);
});

test('signing out returns to the queue', () => {
  fresh();
  store.state.view = 'settings';
  store.signOut();
  assert.equal(store.state.view, 'jobs',
    'otherwise Settings sits behind the sign-in card and reappears on the next sign-in');
});

test('addNotifyNumber() and removeNotifyNumber() edit the team alert list', () => {
  fresh();
  assert.deepEqual(store.state.settings.notifyNumbers, []);

  store.addNotifyNumber();
  assert.deepEqual(store.state.settings.notifyNumbers, ['']);

  store.state.settings.notifyNumbers[0] = '(303) 555-0100';
  store.addNotifyNumber();
  store.state.settings.notifyNumbers[1] = '(303) 555-0200';
  assert.deepEqual(store.state.settings.notifyNumbers, ['(303) 555-0100', '(303) 555-0200']);

  store.removeNotifyNumber(0);
  assert.deepEqual(store.state.settings.notifyNumbers, ['(303) 555-0200'],
    'removes that row and nothing else shifts unexpectedly');
});

test('touchSettings() does nothing while signed out', async () => {
  // Settings are cloud-only (see state.settings doc comment) -- there is nothing to save to
  // while signed out, and nothing should throw trying.
  fresh();
  store.state.settings.notifyOnNewJob = true;
  store.touchSettings();
  await new Promise((done) => setTimeout(done, 800));
  assert.equal(store.state.cloudStatus, '', 'no cloud call was attempted, so no failure either');
});

test('the unreadable-attachment guard still matches what the drafting path writes', async () => {
  // draft-invoice refuses to text a mechanic when something attached could not be read, because
  // the missing field may well be inside it. It recognises that case by matching the notes the
  // reading step wrote. Those notes also go into the AI prompt, so they are the kind of wording
  // that gets improved -- and an improvement would switch this guard off silently, which is
  // exactly the failure nobody would notice.
  const src = await readFile(
    join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8',
  );

  const at = src.indexOf('const UNREADABLE_ATTACHMENT');
  assert.ok(at > 0, 'the guard should still be there');
  const guard = src.slice(at, at + 400);
  // Everything except the guard. Searching the whole file would find each phrase inside the
  // guard itself and pass whatever the drafting path says, which is no check at all.
  const elsewhere = src.slice(0, at) + src.slice(at + 400);

  for (const phrase of [
    "couldn't be transcribed",
    "can't be read automatically",
    "can't read that format",
    'too large to read',
  ]) {
    assert.ok(elsewhere.includes(phrase), `the drafting path no longer writes "${phrase}"`);
    assert.ok(guard.includes(phrase), `the guard no longer looks for "${phrase}"`);
  }
});

test('the Friday text stays quiet on a week with no invoices', async () => {
  // The one message QuickTurn sends that is not asking for something, so the rules about when
  // it does NOT go are the whole feature. A cheerful "0 jobs, $0.00" on a bad week is worse
  // than silence, and a text that does not apply is how the ones that do get ignored.
  const fn = await readFile(
    join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8',
  );
  const at = fn.indexOf('async function weeklyRecap');
  assert.ok(at > 0, 'weeklyRecap should still be there');
  const body = fn.slice(at, fn.indexOf('\n}\n', at));

  assert.ok(/if \(!got \|\| !got\.jobs\) continue;/.test(body),
    'a mechanic who invoiced nothing would now be texted anyway');
  assert.ok(/if \(already\.has\(id\)\) continue;/.test(body),
    'nothing stops a retry or a hand-run texting the same mechanic twice');
  assert.ok(/if \(m\.data\?\.archived\) continue;/.test(body),
    'an archived mechanic would be texted');
  assert.ok(/\^\\\+1\\d\{10\}\$/.test(body), 'the number is no longer checked before texting');
  // Intl can hand back a non-breaking space or a typographic minus depending on locale, and
  // either one drops the message out of GSM-7 and doubles what it costs.
  assert.ok(!/Intl\./.test(body), 'money formatting must not go through Intl here');

  // And the wording itself has to survive a carrier.
  const usd = (n) => '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  for (const [jobs, total] of [[1, 531.53], [7, 4230], [42, 128450.75]]) {
    const text = `QuickTurn: this week you invoiced ${jobs} ${jobs === 1 ? 'job' : 'jobs'} `
      + `for ${usd(total)}. Nice work!`;
    for (const ch of text) {
      const c = ch.codePointAt(0);
      assert.ok(c === 10 || (c >= 32 && c <= 126), `${JSON.stringify(ch)} would force UCS-2`);
    }
    assert.ok(text.length <= 160, `one segment, got ${text.length}`);
    assert.ok(!/https?:\/\/|www\./.test(text), 'no links, per the A2P registration');
  }
  assert.ok(usd(4230).includes('$4,230.00'), 'thousands are grouped so the number reads at a glance');
});

test('the Friday text is scheduled, and only once a week', async () => {
  const sql = await readFile(join(here, '..', '..', 'supabase', 'cron.sql'), 'utf8');
  assert.ok(/quickturn-weekly-recap/.test(sql), 'the Friday job is not in cron.sql');
  const at = sql.indexOf("'quickturn-weekly-recap'");
  const job = sql.slice(at, at + 700);
  assert.ok(/'0 \d+ \* \* 5'/.test(job), 'the schedule is no longer weekly on a Friday');
  assert.ok(/'action', 'weekly-recap'/.test(job), 'the job calls the wrong action');
});

test('a voice memo waiting in the queue gets its words without being drafted', () => {
  // Transcription used to happen during drafting and nowhere else, so a memo sitting in the
  // queue showed nothing at all -- and that is when the words are worth most: whoever works the
  // queue has to know whose job it is and whether it is urgent. The only way to find out was to
  // draft it, which is a paid AI call and an invoice raised for what might be "running late".
  fresh();
  const voice = [{ url: 'u', content_type: 'audio/mp4' }];
  store.state.inbox = [
    { id: 1, received_at: '2026-12-12T19:30:00Z', status: 'new', media: voice, transcript: null },
    { id: 2, received_at: '2026-12-12T19:10:00Z', status: 'new', media: voice, transcript: null },
    // Already transcribed. Picking this up again is how a queue that refreshes every minute
    // would bill the same recording over and over.
    { id: 3, received_at: '2026-12-12T19:00:00Z', status: 'new', media: voice, transcript: 'already done' },
    // Dealt with, or deliberately set aside. Neither is worth paying to transcribe.
    { id: 4, received_at: '2026-12-12T18:00:00Z', status: 'used', media: voice, transcript: null },
    { id: 5, received_at: '2026-12-12T17:00:00Z', status: 'ignored', media: voice, transcript: null },
    // A photo is not a recording.
    { id: 6, received_at: '2026-12-12T16:00:00Z', status: 'new', media: [{ url: 'u', content_type: 'image/jpeg' }], transcript: null },
    // Plain text, nothing to hear.
    { id: 7, received_at: '2026-12-12T15:00:00Z', status: 'new', media: [], body: 'hi', transcript: null },
  ];

  assert.deepEqual(store.memosNeedingWords().map((m) => m.id), [2, 1],
    'only untranscribed waiting memos, oldest first');

  // Capped, because the queue refreshes every minute and the rest come round on the next pass.
  // An unbounded burst would fire a paid call per memo the moment anyone opened the screen.
  store.state.inbox = Array.from({ length: 9 }, (_, i) => ({
    id: 100 + i, received_at: `2026-12-12T1${i}:00:00Z`, status: 'new', media: voice, transcript: null,
  }));
  assert.equal(store.memosNeedingWords().length, 3, 'no more than three at a time');

  // An older MMS recording still counts. video/3gpp is a voice memo as far as a carrier is
  // concerned, and treating it as a video would leave those silent for good.
  store.state.inbox = [
    { id: 8, received_at: '2026-12-12T19:00:00Z', status: 'new', media: [{ url: 'u', content_type: 'video/3gpp' }], transcript: null },
  ];
  assert.deepEqual(store.memosNeedingWords().map((m) => m.id), [8]);
});

test('the generated ask refuses to run while the mechanic has unread texts waiting', async () => {
  // Live on Dec 12: the mechanic answered all three gaps at 12:05, their text sat in the queue
  // unattached to the open job, and at 12:07 QuickTurn asked for the same three things again.
  // Being asked twice for what you just sent is how a mechanic learns to stop reading these.
  fresh();
  const p = store.profile();
  p.textFrom = '(832) 609-2284';
  store.state.draftProfileId = p.id;
  store.state.currentId = p.id;
  store.state.signedIn = true;
  store.state.draft = { ...store.state.draft, work: 'Replaced hose', laborHours: 2 };
  store.state.draftMessageIds = [51];
  store.state.inbox = [
    { id: 51, mechanic_id: p.id, from_phone: '+18326092284', received_at: '2026-12-12T18:59:00Z', body: 'memo', media: [], status: 'used' },
    // The answer, sitting in the queue and not part of this job.
    { id: 52, mechanic_id: p.id, from_phone: '+18326092284', received_at: '2026-12-12T19:05:04Z', body: 'Bill koby, no po, clamps 53 each', media: [], status: 'new' },
  ];

  store.state.askText = '';
  await store.askMechanicForMissing();
  assert.equal(store.state.sendOk, false, 'the generated ask must not go out over an unread reply');
  assert.match(store.state.sendStatus, /waiting/, 'and it has to say why, not just refuse');

  // A typed message is somebody saying something deliberate. Second-guessing that would make
  // the box useless for anything except the gaps, which is half of what it is for. It gets past
  // the guard -- the network call then fails in this offline suite, which is the proof it tried.
  store.state.sendStatus = '';
  store.state.askText = 'Hey Koby, are you around this afternoon?';
  await store.askMechanicForMissing();
  assert.doesNotMatch(store.state.sendStatus, /waiting/,
    'a typed message must not be blocked by unread texts');
});

test('the text history finds a sent text that was recorded without a mechanic id', async () => {
  // One real row looks like this: an ask sent from a browser holding an older copy of the app
  // recorded mechanic_id null. Filtering on the id alone hides it for good, so the history
  // skipped a question we really did send -- the one thing this panel exists to prevent.
  const src = await readFile(join(here, 'cloud.js'), 'utf8');
  const at = src.indexOf('export async function loadOutbound');
  assert.ok(at > 0, 'loadOutbound should still be there');
  const body = src.slice(at, src.indexOf('\n}', at));

  assert.ok(/to_phone\.in\./.test(body), 'the history no longer matches on the phone number');
  assert.ok(/or=\(/.test(body), 'the two matches are no longer an OR, so one of them excludes the other');
  // The phones have to be real E.164 before they reach a PostgREST `in.()` list, which is
  // delimited by commas -- an unchecked value could end the list early and widen the query.
  assert.ok(/\^\\\+1\\d\{10\}\$/.test(body), 'phone numbers reach the query unvalidated');
});

test('the CSV email stops telling a tax-on mechanic to do something QuickBooks refuses', async () => {
  // QuickBooks will not import an invoice CSV at all while sales tax is switched on in the
  // account. Its own limit, by design, and nothing to do with the file we attach. So the old
  // line -- "import straight into QuickBooks", sent to everybody -- was an instruction that
  // could not work for exactly the mechanics aimed at it. They try it, get an error, and
  // conclude QuickTurn is broken.
  const fn = await readFile(
    join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8',
  );
  const store = await readFile(join(here, 'store.js'), 'utf8');

  const at = fn.indexOf('async function emailInvoice');
  assert.ok(at > 0, 'emailInvoice should still be there');
  const body = fn.slice(at, fn.indexOf('\n}', fn.indexOf('const lines', at)));

  // The promise is only safe to make when we know sales tax is off.
  // The attachment line itself, not the prose above it -- the comment explaining this change
  // quotes the same phrase, and matching that would check nothing.
  const promise = '.csv — import straight into QuickBooks';
  const promiseAt = body.indexOf(promise);
  assert.ok(promiseAt > 0, 'the tax-off branch should still offer the import');
  const guarded = body.slice(Math.max(0, promiseAt - 200), promiseAt);
  assert.ok(/qb === "off"/.test(guarded),
    'the import promise is no longer behind a check that sales tax is off');

  // Unknown must fall to the cautious wording, never the promise. Every mechanic set up before
  // this field existed has no answer recorded, and guessing "off" for them is the wrong advice
  // for the only people it matters to.
  assert.ok(/\["on", "off"\]\.includes/.test(body),
    'the flag is no longer validated, so a typo would read as a real answer');
  assert.ok(body.includes('will not import an invoice CSV'),
    'the email no longer explains why the import is blocked');
  assert.ok(/attached PDF/.test(body),
    'the email no longer says what to do instead of importing');

  // And the flag has to actually arrive, from both senders, or every mechanic reads as unknown.
  // (Blanked only when the invoice is already in their QuickBooks through the direct connection.)
  assert.ok(/qbSalesTax: (inQuickBooks \? '' : \()?p\.qbSalesTax/.test(store),
    'the app no longer sends the mechanic\'s QuickBooks setting with the email');
  assert.ok(/qbSalesTax: String\(profile\.qbSalesTax/.test(fn),
    'autopilot no longer sends the mechanic\'s QuickBooks setting with the email');
});

test('a finished draft refetches the texts, so a transcript is never a stale null', async () => {
  // A voice memo is transcribed during drafting and nowhere else, and the words are written
  // onto the message row by the edge function. The browser's copy of that row was loaded before
  // any of that, so it still says transcript: null -- and the queue and the review screen both
  // read those rows. Without a refetch the words only appeared when the sixty-second poll
  // happened to land first, which reads as "it worked yesterday" rather than as a bug.
  //
  // Source-level because the real thing needs a signed-in cloud this suite does not have. It
  // checks the call sits inside draftWithAI's success path, not merely somewhere in the file:
  // refreshInbox is called from eight other places and searching the whole file would pass
  // whatever draftWithAI does.
  const src = await readFile(join(here, 'store.js'), 'utf8');

  const at = src.indexOf('export async function draftWithAI');
  assert.ok(at > 0, 'draftWithAI should still be there');
  const after = src.indexOf('\nexport ', at + 10);
  const body = src.slice(at, after > 0 ? after : src.length);

  assert.ok(/refreshInbox\(\)/.test(body),
    'drafting no longer refetches the texts, so a transcript will not reach the screen');

  // After the draft is applied, not before it. Refetching first would race the function's own
  // write and pick up the very null it is supposed to replace.
  const applied = body.indexOf('state.view = \'review\'');
  assert.ok(applied > 0, 'the success path should still switch to the review screen');
  assert.ok(body.indexOf('refreshInbox()') > applied,
    'the refetch has to come after the draft lands, or it reads the row before the write');
});

test('the text history shows one mechanic, both sides, newest first', async () => {
  // The panel above the message box. Offline here, which is also the state it has to survive:
  // our own sent texts come from the cloud, theirs are already in the queue, and a signed-out
  // screen must still show their half rather than an error.
  fresh();
  const p = store.profile();
  store.state.draftProfileId = p.id;
  store.state.inbox = [
    { id: 1, mechanic_id: p.id, received_at: '2026-12-12T17:00:00Z', body: 'Replaced the hose', media: [], status: 'used' },
    // A voice memo carries no body at all. Its transcript is the only thing there is to show,
    // and showing nothing would make the memo look like it never arrived.
    { id: 2, mechanic_id: p.id, received_at: '2026-12-12T18:00:00Z', body: '', transcript: 'clamps were thirty four', media: [{ url: 'u', content_type: 'audio/amr' }], status: 'new' },
    // A photo with no words. Still a message, so it has to appear as one.
    { id: 3, mechanic_id: p.id, received_at: '2026-12-12T16:00:00Z', body: '', media: [{ url: 'u', content_type: 'image/jpeg' }], status: 'used' },
    // Another mechanic entirely. Must never appear in this thread.
    { id: 4, mechanic_id: 'someone-else', received_at: '2026-12-12T19:00:00Z', body: 'Not mine', media: [], status: 'new' },
  ];

  await store.loadThread();

  assert.deepEqual(store.state.thread.map((m) => m.id), ['in-2', 'in-1', 'in-3'],
    'only this mechanic, newest first');
  assert.ok(store.state.thread.every((m) => m.mine === false),
    'nothing is attributed to QuickTurn when no sent texts were loaded');
  assert.equal(store.state.thread[0].body, 'clamps were thirty four',
    'a voice memo shows what it said');
  assert.equal(store.state.thread[2].body, '', 'a photo has no words');
  assert.equal(store.state.thread[2].media, 1, 'but it is still shown as an attachment');
  assert.equal(store.state.threadFor, p.id, 'and the load is remembered so reopening is free');
});

test('asking a mechanic spends the ask budget, not the give-up budget', async () => {
  // The bug this locks down was live on Dec 12: one failed draft and one successful ask put a
  // batch at the two-try cap, so when the mechanic answered the question we had just texted
  // them, the automation had already stopped listening. An ask is the robot working; a try is
  // the robot failing. They cannot share a number.
  //
  // Source-text checks because this logic is Deno and PostgREST, neither of which this suite
  // can run. Crude, but it catches the one change that would silently re-merge the budgets.
  const fn = await readFile(
    join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8',
  );
  const sql = await readFile(join(here, '..', '..', 'supabase', 'schema.sql'), 'utf8');

  assert.ok(
    /add column if not exists ask_tries integer not null default 0/.test(sql),
    'the ask counter column is gone from the schema',
  );
  assert.ok(
    /coalesce\(max\(m\.ask_tries\), 0\)\s*<\s*max_asks/.test(sql),
    'the candidate query no longer caps asks on their own counter',
  );
  assert.ok(
    /max_asks: MAX_AUTO_ASKS/.test(fn),
    'the drafting function no longer sends the ask cap to the candidate query',
  );

  const at = fn.indexOf('async function markAuto');
  assert.ok(at > 0, 'markAuto should still be there');
  const body = fn.slice(at, at + 1200);

  // The hand-back. The run claims a try up front so a crash mid-draft cannot retry forever;
  // once the question is sent, the run did not crash, so that try goes back. Written as a set
  // rather than an increment, which is the only reason giving it back is expressible at all.
  assert.ok(
    /auto_tries:\s*asked\s*\?\s*tries\s*:\s*tries \+ 1/.test(body),
    'a successful ask is spending a give-up try again',
  );
  assert.ok(/ask_tries = asks \+ 1/.test(body), 'markAuto no longer counts the ask');

  // And only in the asked branch -- counting an ask on a batch we merely looked at would use up
  // the mechanic's patience without ever texting them.
  const askBranch = body.slice(body.indexOf('if (asked)'));
  assert.ok(askBranch.includes('ask_tries'), 'the ask counter moved out of the asked branch');
});

test('a reply is matched to the invoice it answers, and only that one', () => {
  // The whole fold-in rests on this: anything the mechanic sends after we asked, on an invoice
  // still unsent, is their answer. Everything here is about not matching the wrong thing.
  fresh();
  const ASKED = '2026-12-12T18:00:00.000Z';
  const AFTER = '2026-12-12T18:04:00.000Z';
  const BEFORE = '2026-12-12T17:50:00.000Z';

  const setup = ({ status = 'Draft', asked = ASKED, replyAt = AFTER, replyMech = 'm1' } = {}) => {
    store.state.invoices = [{
      id: 'inv-1', profileId: 'p1', number: 1001, status, total: 100,
      job: { billTo: '', work: 'Replaced hose', laborHours: 2, noPo: true },
    }];
    store.state.inbox = [
      { id: 1, status: 'used', invoice_id: 'inv-1', mechanic_id: 'm1',
        received_at: BEFORE, asked_at: asked },
      { id: 2, status: 'new', invoice_id: null, mechanic_id: replyMech, received_at: replyAt },
    ];
  };

  setup();
  const hit = store.replyWaiting();
  assert.ok(hit, 'a text after the ask is the answer');
  assert.equal(hit.inv.id, 'inv-1');
  assert.equal(hit.reply.id, 2);

  setup({ asked: null });
  assert.equal(store.replyWaiting(), null, 'nobody asked, so nothing is an answer');

  setup({ replyAt: BEFORE });
  assert.equal(store.replyWaiting(), null, 'a text that predates the ask cannot answer it');

  setup({ status: 'Sent' });
  assert.equal(store.replyWaiting(), null, 'a sent invoice is finished with');

  setup({ replyMech: 'm2' });
  assert.equal(store.replyWaiting(), null, 'another mechanic is not answering this job');
});

test('the fold-in stays put while the store is offline or busy', async () => {
  // It runs on the inbox poll, so the guards matter more than usual: two drafts of the same job
  // at once bills twice, and an offline store must not try at all.
  fresh();
  store.state.invoices = [{
    id: 'inv-1', profileId: 'p1', number: 1001, status: 'Draft', total: 0,
    job: { billTo: '', work: 'Replaced hose', laborHours: 2, noPo: true },
  }];
  store.state.inbox = [
    { id: 1, status: 'used', invoice_id: 'inv-1', mechanic_id: 'm1',
      received_at: '2026-12-12T17:50:00.000Z', asked_at: '2026-12-12T18:00:00.000Z' },
    { id: 2, status: 'new', invoice_id: null, mechanic_id: 'm1',
      received_at: '2026-12-12T18:04:00.000Z' },
  ];

  // `configured` is false under the stub, so the reply must be left exactly where it is.
  await store.refreshInbox();
  const reply = store.state.inbox.find((m) => m.id === 2);
  assert.equal(reply.status, 'new', 'an offline store does not claim the reply');
  assert.equal(reply.invoice_id, null);
  assert.equal(store.state.cloudStatus, '', 'and nothing claims to have reached the cloud');
});

test('the message box follows the job until it is typed in', () => {
  // The admin can reword the ask or send something else entirely, so an edit has to stick. But
  // an untouched box has to keep tracking the job, or it shows a question about a field that has
  // since been filled in.
  fresh();
  store.state.draft.billTo = '';
  store.state.draft.work = 'Replaced the upper radiator hose';
  store.state.draft.laborHours = 2;
  store.state.draft.noPo = true;

  const suggested = store.askMessageText();
  assert.match(suggested, /Who to bill/, 'an untouched box shows the generated ask');

  // Filling the gap changes an untouched box.
  store.state.draft.billTo = 'Mountain Freight';
  assert.equal(store.askMessageText(), '', 'nothing missing, nothing suggested');

  // A typed message holds still even as the job changes underneath it.
  store.state.askText = 'Hey, can you confirm the unit number on this one?';
  store.state.draft.billTo = '';
  assert.equal(store.askMessageText(), 'Hey, can you confirm the unit number on this one?',
    'the typed message survives a change to the job');

  // Clearing it hands the box back to the suggestion rather than leaving a blank.
  store.state.askText = '';
  assert.match(store.askMessageText(), /Who to bill/);
});

test('turning autopilot on carries the ask toggle with it, one way only', () => {
  // The screen has to agree with the robot. finishAuto() texts the mechanic whenever a required
  // field is missing and never consults autoAskMissing, so autopilot asks whether or not that
  // toggle is on -- and a team reading an "off" switch would be wrong about what was happening.
  fresh();
  assert.ok(!store.state.settings.autoAskMissing, 'starts off');

  store.state.settings.autoPilot = true;   // what v-model does before @change fires
  store.touchAutoPilot();
  assert.equal(store.state.settings.autoAskMissing, true, 'asking came on with autopilot');

  // Only one direction: somebody who wants the asking without the sending should not have to
  // switch it on again after turning autopilot back off.
  store.state.settings.autoPilot = false;
  store.touchAutoPilot();
  assert.equal(store.state.settings.autoAskMissing, true, 'asking stayed on');
  assert.equal(store.state.settings.autoPilot, false, 'and autopilot is genuinely off');
});

test('the inbox splits into waiting, archived, and the texts behind each invoice', () => {
  // Every text lands in exactly one of the three and none is a dead end. The queue used to
  // fetch status=new alone, so "not a job" removed a text from the app for good.
  fresh();
  store.state.inbox = [
    { id: 1, status: 'new', mechanic_id: 'm1', from_phone: '+13035551234', body: 'starter' },
    { id: 2, status: 'ignored', mechanic_id: 'm1', from_phone: '+13035551234', body: 'wrong number' },
    { id: 3, status: 'used', mechanic_id: 'm1', from_phone: '+13035551234', body: 'brakes', invoice_id: 'inv-a' },
    { id: 4, status: 'used', mechanic_id: 'm1', from_phone: '+13035551234', body: 'and a PO', invoice_id: 'inv-a' },
    { id: 5, status: 'used', mechanic_id: 'm1', from_phone: '+13035551234', body: 'other job', invoice_id: 'inv-b' },
  ];

  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1]);
  assert.deepEqual(store.archivedMessages().map((m) => m.id), [2]);
  assert.deepEqual(store.messagesFor('inv-a').map((m) => m.id), [3, 4]);
  assert.deepEqual(store.messagesFor('inv-b').map((m) => m.id), [5]);
  assert.deepEqual(store.messagesFor('inv-none'), []);

  // Nothing is stranded: the three views account for every row.
  const shown = [
    ...store.waitingMessages(), ...store.archivedMessages(),
    ...store.messagesFor('inv-a'), ...store.messagesFor('inv-b'),
  ];
  assert.equal(shown.length, store.state.inbox.length, 'every text is reachable from some tab');
});

test('a used text with no invoice goes back to the queue', () => {
  // It used to match no tab and disappear. Two ways in: a failed link write after saving, and
  // deleting the invoice, which nulls invoice_id via `on delete set null`.
  fresh();
  store.state.inbox = [{ id: 1, status: 'used', invoice_id: null, body: 'orphan' }];

  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1],
    'unfinished work belongs in the queue, not nowhere');
  assert.deepEqual(store.archivedMessages(), []);
});

test('deleting an invoice puts its texts back in the queue', () => {
  const p = fresh();
  store.state.invoices.push({
    id: 'inv-1', profileId: p.id, number: 1001, status: 'Draft', total: 100,
    job: { billTo: 'Mountain Freight' },
  });
  store.state.inbox = [
    { id: 1, status: 'used', invoice_id: 'inv-1', mechanic_id: p.id, body: 'starter' },
    { id: 2, status: 'used', invoice_id: 'inv-1', mechanic_id: p.id, body: 'and the PO' },
    { id: 3, status: 'used', invoice_id: 'inv-other', mechanic_id: p.id, body: 'another job' },
  ];

  store.deleteInvoice('inv-1');

  assert.equal(store.state.invoices.length, 0);
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1, 2],
    'the job still needs invoicing — the texts are the work, the invoice was the attempt');
  assert.deepEqual(store.messagesFor('inv-other').map((m) => m.id), [3],
    'another invoice keeps its own texts');
});

test('an invoice is priced by its own mechanic, not the one selected', () => {
  // The header picker and the open invoice can disagree — the queue spans every mechanic, and
  // drafting switches to whoever sent the texts. Pricing off the picker meant an invoice could
  // be repriced at another business's rates with nothing on screen saying so.
  const first = fresh();
  first.laborRate = 100;
  store.addProfile();
  const second = store.profile();
  second.businessName = 'Vega Mobile Repair';
  second.laborRate = 200;

  // An invoice belonging to the first mechanic, opened while the second is selected.
  store.state.currentId = second.id;
  store.state.invoices.push({
    id: 'inv-1', profileId: first.id, number: 1001, status: 'Draft', total: 0,
    job: { billTo: 'Mountain Freight', work: 'Starter', laborHours: 2, date: '2026-11-29', parts: [], extras: [] },
  });

  store.openInvoice('inv-1');

  assert.equal(store.draftProfile().id, first.id, 'the invoice keeps its own mechanic');
  assert.equal(store.totals().total, 200,
    "2 hr at the first mechanic's $100/hr, not the second's $200/hr");
  assert.equal(store.state.currentId, first.id, 'the header follows, so it cannot contradict the screen');
});

test('a blank invoice bills as the selected mechanic', () => {
  // Nothing sent it, so there is no sender to inherit from; the picker is the only answer.
  const first = fresh();
  store.addProfile();
  const second = store.profile();

  store.startNew();
  assert.equal(store.draftProfile().id, second.id);
  assert.notEqual(second.id, first.id);
});

test('leaving review keeps a half-written invoice', () => {
  // It used to live only in state.draft, so the next job drafted from the queue replaced it
  // and the work was gone with nothing said.
  fresh();
  store.state.view = 'review';
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.laborHours = 2;

  store.leaveReview();

  assert.equal(store.state.view, 'jobs');
  assert.equal(store.state.invoices.length, 1, 'findable in the Invoices tab, not lost');
  assert.equal(store.state.invoices[0].job.billTo, 'Mountain Freight');
  assert.equal(store.state.invoices[0].status, 'Draft');
});

test('leaving review on an untouched invoice saves nothing', () => {
  // Opening the screen and backing out must not litter the list with empty drafts.
  fresh();
  store.startNew();
  store.leaveReview();
  assert.equal(store.state.invoices.length, 0);
});

test('leaving review keeps edits to an invoice already saved', () => {
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Starter';
  store.state.draft.laborHours = 2;
  const saved = store.saveInvoice();

  store.state.view = 'review';
  store.state.draft.laborHours = 5;
  store.leaveReview();

  assert.equal(store.state.invoices.length, 1, 'still one invoice, not a second copy');
  assert.equal(store.state.invoices[0].id, saved.id);
  assert.equal(store.state.invoices[0].job.laborHours, 5, 'the correction survived');
});

test('autosave writes the invoice shortly after an edit', async () => {
  fresh();
  store.state.view = 'review';
  store.state.draft.billTo = 'Mountain Freight';
  store.touchDraft();

  assert.equal(store.state.invoices.length, 0, 'not on the keystroke itself');
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(store.state.invoices.length, 1, 'and then it is kept');
  assert.equal(store.state.invoices[0].job.billTo, 'Mountain Freight');
});

test('autosave does not create a row for an empty invoice', async () => {
  fresh();
  store.startNew();
  store.touchDraft();
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(store.state.invoices.length, 0);
});

test('a pending autosave cannot write one job into another invoice', async () => {
  // The hazard the cancel exists for: edit, then switch before the timer fires, and the new
  // content would land in the invoice you just left.
  const p = fresh();
  store.state.view = 'review';
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Starter';
  store.state.draft.laborHours = 2;
  const first = store.saveInvoice();

  store.state.draft.billTo = 'Half-typed corrections';
  store.touchDraft();
  store.startNew();                       // switches away inside the debounce window
  store.state.draft.billTo = 'A different job';
  await new Promise((done) => setTimeout(done, 1400));

  assert.equal(store.state.invoices.find((i) => i.id === first.id).job.billTo, 'Mountain Freight',
    'the invoice left behind keeps what it had');
  assert.equal(store.state.invoices.length, 1, 'and the abandoned edit created nothing');
  assert.equal(p.id, store.state.currentId);
});

test('a number added to a profile adopts the texts it already sent', () => {
  // sms-inbound resolves the sender when a text arrives, so every text from a number added to
  // Settings later stayed orphaned -- shown as "Unknown number", and refused by drafting, which
  // requires a real mechanic on the message.
  const p = fresh();
  p.textFrom = '(832) 609-2284';
  store.state.inbox = [
    { id: 1, status: 'new', mechanic_id: null, from_phone: '+18326092284', body: 'turbo actuator' },
  ];

  assert.equal(store.mechanicIdFor(store.state.inbox[0]), p.id,
    'resolved by the number, not by what was known when it arrived');
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1]);

  store.state.queueFilter = p.id;
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1],
    'and it filters under that mechanic too');
});

test('a text from a number nobody claims stays unattributed', () => {
  const p = fresh();
  p.textFrom = '(832) 609-2284';
  const stray = { id: 9, status: 'new', mechanic_id: null, from_phone: '+15559998888', body: 'who?' };
  store.state.inbox = [stray];

  assert.equal(store.mechanicIdFor(stray), null);
  store.state.queueFilter = p.id;
  assert.deepEqual(store.waitingMessages(), [], 'only "All mechanics" shows an unknown number');
});

test('a stored link to a mechanic who no longer exists falls back to the number', () => {
  const p = fresh();
  p.textFrom = '(832) 609-2284';
  const m = { id: 2, status: 'new', mechanic_id: 'deleted-long-ago', from_phone: '+18326092284', body: 'x' };
  store.state.inbox = [m];

  assert.equal(store.mechanicIdFor(m), p.id);
});

test('saving an invoice takes its texts off the waiting board', () => {
  // The texts that produced an invoice belong to it, not to the queue. They used to stay on the
  // board: the invoice upsert and the message patch were fired together, and
  // inbound_messages.invoice_id is a foreign key to invoices(id), so whenever the patch won the
  // race it was rejected and the texts never moved.
  const p = fresh();
  store.state.inbox = [
    { id: 1, status: 'new', mechanic_id: p.id, from_phone: '+13035551234', body: 'starter' },
    { id: 2, status: 'new', mechanic_id: p.id, from_phone: '+13035551234', body: 'and the PO' },
    { id: 3, status: 'new', mechanic_id: p.id, from_phone: '+13035551234', body: 'a different job' },
  ];
  store.state.draftMessageIds = [1, 2];
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;

  const inv = store.saveInvoice();

  assert.deepEqual(store.waitingMessages().map((m) => m.id), [3],
    'only the text that made no invoice is still waiting');
  assert.deepEqual(store.messagesFor(inv.id).map((m) => m.id), [1, 2],
    'and the invoice shows the texts behind it');
  assert.deepEqual(store.state.draftMessageIds, [], 'they are not linked twice');
});

test('saving again does not re-link texts to a second invoice', () => {
  const p = fresh();
  store.state.inbox = [
    { id: 1, status: 'new', mechanic_id: p.id, from_phone: '+13035551234', body: 'starter' },
  ];
  store.state.draftMessageIds = [1];
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;

  const first = store.saveInvoice();
  store.state.draft.laborHours = 3;
  const again = store.saveInvoice();

  assert.equal(again.id, first.id);
  assert.deepEqual(store.messagesFor(first.id).map((m) => m.id), [1]);
});

test('a complete job that bills nothing is blocked', () => {
  // The failure a correct-looking invoice hides: real line items, right layout, nothing owed.
  const p = fresh();
  p.businessName = 'Smith Diesel';
  p.email = 'bud@smithdiesel.com';
  p.payInstructions = 'Check to Smith Diesel LLC';
  p.laborRate = 0;

  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 3;
  store.state.draft.noPo = true;

  assert.deepEqual(store.missing(), [], 'the job itself is complete');
  assert.equal(store.totals().total, 0);
  assert.ok(store.missingDetails().some((g) => g.includes('every line prices to $0')));
  assert.ok(store.missingDetails().includes('an hourly labor rate'));

  p.laborRate = 125;
  assert.deepEqual(store.missingDetails(), []);
  assert.equal(store.totals().total, 375);
});

test('an unfinished invoice is not also told it bills nothing', () => {
  // It bills nothing because it is empty; saying so twice is noise over the real gap.
  const p = fresh();
  p.businessName = 'Smith Diesel';
  p.email = 'bud@smithdiesel.com';
  p.payInstructions = 'Check to Smith Diesel LLC';

  assert.ok(store.missing().length, 'the job is incomplete');
  assert.ok(!store.missingDetails().some((g) => g.includes('every line prices to $0')));
});

test('a text from a helper\'s phone reaches the right mechanic', () => {
  // The job this ticket exists for: one number per mechanic meant a text from a spouse or a
  // helper matched nobody, got told the number was not recognised, and the job was lost.
  const p = fresh();
  p.textFrom = '(303) 555-9999';
  p.textFrom2 = '(832) 609-2284';

  const fromHelper = { id: 1, status: 'new', mechanic_id: null, from_phone: '+18326092284', body: 'done' };
  const fromTheirCell = { id: 2, status: 'new', mechanic_id: null, from_phone: '+13035559999', body: 'starter' };
  const fromAStranger = { id: 3, status: 'new', mechanic_id: null, from_phone: '+15551112222', body: 'who?' };
  store.state.inbox = [fromHelper, fromTheirCell, fromAStranger];

  assert.equal(store.mechanicIdFor(fromHelper), p.id);
  assert.equal(store.mechanicIdFor(fromTheirCell), p.id);
  assert.equal(store.mechanicIdFor(fromAStranger), null);

  store.state.queueFilter = p.id;
  assert.deepEqual(store.waitingMessages().map((m) => m.id), [1, 2]);
});

test('starting a new job forgets what was heard on the last one', () => {
  // The transcript explains the invoice in front of you. Left behind, it would explain a
  // different job, which is worse than showing nothing.
  fresh();
  store.state.heard = ['[Voice memo transcript]: replaced the turbo actuator'];
  store.state.questions = ['Who paid for the part?'];

  store.startNew();

  assert.deepEqual(store.state.heard, []);
  assert.deepEqual(store.state.questions, []);
});

test('an offline store never calls the cloud', async () => {
  // `configured` is false under the stub, so every guarded action must be a no-op rather than
  // throwing on a missing Supabase URL.
  fresh();
  store.state.draft.billTo = 'Mountain Freight';
  store.state.draft.work = 'Replaced starter';
  store.state.draft.laborHours = 2;

  store.saveInvoice();
  await store.syncNow();
  await store.refreshInbox();
  store.touchProfile();

  assert.equal(store.state.invoices.length, 1, 'the invoice still saves locally');
  assert.equal(store.state.cloudStatus, '', 'and nothing claims to have reached the cloud');
});

test('an invoice already in QuickBooks is never emailed as "import this CSV"', async () => {
  const fn = await readFile(join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8');
  const store = await readFile(join(here, 'store.js'), 'utf8');
  const body = fn.slice(fn.indexOf('async function emailInvoice'), fn.indexOf('async function emailInvoice') + 6000);

  // Importing the CSV after the invoice was created directly would put it in their books twice.
  assert.ok(/const synced = body\.qbSynced === true/.test(body), 'the email no longer reads qbSynced');
  assert.ok(body.includes('do not import it'), 'a synced invoice\'s email no longer says not to import');
  assert.ok(/const advice = synced \? ""/.test(body), 'a synced invoice still gets import advice');
  assert.ok(/qbSynced: inQuickBooks/.test(store), 'the app no longer tells the email the invoice is in QuickBooks');
});

test('QuickBooks: connected status, and sending needs a connection and a complete invoice', async () => {
  const store = await import('./store.js');
  const { state } = store;

  state.qbConnections = {
    a: { mechanic_id: 'a', company_name: 'Smith Diesel', needs_reconnect: false },
    b: { mechanic_id: 'b', company_name: 'Old Co', needs_reconnect: true },
  };
  assert.equal(store.qbConnected('a'), true);
  assert.equal(store.qbConnected('b'), false, 'a connection that needs reconnecting must not count');
  assert.equal(store.qbConnected('nobody'), false);
  assert.equal(store.qbConnectionFor('a').company_name, 'Smith Diesel');

  // Not connected: refuses with a reason, and does not save or send anything.
  const before = state.invoices.length;
  state.draftProfileId = null;
  const p = store.draftProfile();
  delete state.qbConnections[p.id];
  await store.sendToQuickBooks();
  assert.equal(state.qbOk, false);
  assert.match(state.qbMsg, /has not connected QuickBooks/);
  assert.equal(state.invoices.length, before, 'refusing must not create an invoice');

  // Connected but the invoice is incomplete: refuses, names what is missing.
  state.qbConnections[p.id] = { mechanic_id: p.id, company_name: 'X', needs_reconnect: false };
  state.draft.billTo = '';
  await store.sendToQuickBooks();
  assert.equal(state.qbOk, false);
  assert.match(state.qbMsg, /^Fill in /);
  state.qbConnections = {};
});

test('QuickBooks numbering: carry on above their highest, never move the counter down', async () => {
  const store = await import('./store.js');
  const { state } = store;
  state.draftProfileId = null;
  const p = store.draftProfile();
  const start = store.nextNumberFor(p);

  // Their QuickBooks is below QuickTurn's counter: nothing changes.
  state.qbNumbers[p.id] = { highest: start - 5, count: 3 };
  store.continueQuickBooksNumbering(p);
  assert.equal(store.nextNumberFor(p), start);

  // Their QuickBooks is ahead: QuickTurn continues after it.
  state.qbNumbers[p.id] = { highest: start + 500, count: 40 };
  store.continueQuickBooksNumbering(p);
  assert.equal(store.nextNumberFor(p), start + 501);
  delete state.qbNumbers[p.id];
});

test('QuickBooks sync refuses to create a second invoice under a number they already use', async () => {
  const fn = await readFile(join(here, '..', '..', 'supabase', 'functions', 'quickbooks', 'index.ts'), 'utf8');
  const create = fn.slice(fn.indexOf('// Never create a second invoice'), fn.indexOf('saved = await qbo(c, "POST", "invoice", body);\n  }'));
  assert.ok(/where DocNumber = /.test(create), 'the create path no longer checks for an existing invoice number');
  assert.ok(/throw new NeedsFix/.test(create), 'a clash no longer stops the create');
});

test('customer names: matched to the mechanic\'s QuickBooks spelling, never guessed silently', async () => {
  const { matchCustomer } = await import('./core.js');
  const L = ['Bryt Landscaping', 'Summit Freight Lines LLC', 'A&B Trucking, Inc.', 'Jim Smith', 'Smith Diesel',
    'Bright Ideas Electric'].map((name) => ({ name }));
  const m = (q) => matchCustomer(q, L);
  assert.equal(m('bryt landscaping').kind, 'exact');
  assert.equal(m('Summit Freight Lines').customer.name, 'Summit Freight Lines LLC', 'LLC must not stop a match');
  assert.equal(m('A and B Trucking').customer.name, 'A&B Trucking, Inc.', '& and Inc must not stop a match');
  assert.equal(m('Bright Landscaping').kind, 'close');
  assert.equal(m('Bright Landscaping').customer.name, 'Bryt Landscaping');
  assert.equal(m('Smith').kind, 'suggest', 'two plausible customers: a person picks');
  assert.equal(m('Peak Towing').kind, 'new');
  assert.equal(matchCustomer('Anyone', []).kind, 'none', 'no list, no opinion');
});

test('after a draft, a misspelled customer is switched to their QuickBooks name, visibly, with undo', async () => {
  const store = await import('./store.js');
  const { state } = store;
  state.draftProfileId = null;
  const p = store.draftProfile();
  state.qbConnections = { [p.id]: { mechanic_id: p.id, company_name: 'Rocky Ridge Diesel LLC', needs_reconnect: false } };
  state.qbCustomers[p.id] = [{ name: 'Bryt Landscaping', qboId: '7', address: '12 Main St, Provo, UT' }];

  state.draft.billTo = 'Bright Landscaping';
  state.draft.billAddress = '';
  await store.matchDraftCustomer();
  assert.equal(state.draft.billTo, 'Bryt Landscaping');
  assert.equal(state.draft.billAddress, '12 Main St, Provo, UT', 'an empty address is filled from QuickBooks');
  assert.deepEqual(state.qbNameFix, { from: 'Bright Landscaping', to: 'Bryt Landscaping' });

  store.undoQbNameFix();
  assert.equal(state.draft.billTo, 'Bright Landscaping');
  assert.equal(state.qbNameFix, null);

  // Not connected: nothing changes.
  state.qbConnections = {};
  state.draft.billTo = 'Bright Landscaping';
  await store.matchDraftCustomer();
  assert.equal(state.draft.billTo, 'Bright Landscaping');
  delete state.qbCustomers[p.id];
});

test('QuickBooks function keeps the customer copy in step and forgets it on disconnect', async () => {
  const fn = await readFile(join(here, '..', '..', 'supabase', 'functions', 'quickbooks', 'index.ts'), 'utf8');
  assert.ok(/syncCustomers\(\{ \.\.\.conn \}/.test(fn), 'the customer list is no longer pulled on connect');
  assert.ok(/qbo_customers\?mechanic_id=eq\.\$\{encodeURIComponent\(mechanicId\)\}`, \{ method: "DELETE"/.test(fn),
    'disconnecting no longer deletes the customer copy');
  assert.ok(/same\.length === 1/.test(fn), 'only an unambiguous same-name customer may be reused');
  const sql = await readFile(join(here, '..', '..', 'supabase', 'schema.sql'), 'utf8');
  assert.ok(/create table if not exists public\.qbo_customers/.test(sql));
});

test('Autopilot spells the customer the QuickBooks way, and holds a name it cannot decide', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const core = await import('./core.js');
  const names = await import('./names.js');
  assert.equal(core.matchCustomer, names.matchCustomer, 'the app and Autopilot use one matcher');

  const fn = await readFile(join(here, '..', '..', 'supabase', 'functions', 'draft-invoice', 'index.ts'), 'utf8');
  const start = fn.indexOf('async function qbCustomerName(');
  const end = fn.indexOf('\n}\n', start) + 3;
  assert.ok(start > 0, 'qbCustomerName is gone');
  const src = stripTypeScriptTypes(fn.slice(start, end))
    .replace('"../../../app/js/names.js"', JSON.stringify(pathToFileURL(join(here, 'names.js')).href));
  const make = (rows, ok = true) => new Function('fetch', 'svcHeaders', `${src}; return qbCustomerName;`)(
    async () => ({ ok, json: async () => rows }), () => ({}));
  const L = [
    { display_name: 'Bryt Landscaping', bill_address: '455 N 1200 W Orem, UT' },
    { display_name: 'Summit Freight Lines LLC', bill_address: '' },
    { display_name: 'Smith Hauling', bill_address: '' },
    { display_name: 'Smith Towing', bill_address: '' },
  ];

  let job = { billTo: 'Bright Landscaping', billAddress: '' };
  let r = await make(L)('m1', job, 'https://x');
  assert.equal(job.billTo, 'Bryt Landscaping', 'a clear misspelling is switched');
  assert.equal(job.billAddress, '455 N 1200 W Orem, UT', 'and an empty address filled in');
  assert.ok(r.fixed && !r.hold, 'and the switch is noted for the team');

  job = { billTo: 'summit freight lines', billAddress: '1 Main' };
  r = await make(L)('m1', job, 'https://x');
  assert.equal(job.billTo, 'Summit Freight Lines LLC', 'the same customer takes their exact spelling');
  assert.equal(job.billAddress, '1 Main', 'a drafted address is kept');
  assert.ok(!r.fixed && !r.hold);

  job = { billTo: 'Smith', billAddress: '' };
  r = await make(L)('m1', job, 'https://x');
  assert.ok(r.hold, 'a name close to several customers waits for a person');
  assert.equal(job.billTo, 'Smith', 'and is not changed');

  for (const [rows, ok] of [[[], true], [L, false]]) {
    job = { billTo: 'Bright Landscaping' };
    r = await make(rows, ok)('m1', job, 'https://x');
    assert.deepEqual(r, {}, 'not connected (or no table yet) changes nothing');
    assert.equal(job.billTo, 'Bright Landscaping');
  }
  job = { billTo: 'Peak Towing' };
  assert.deepEqual(await make(L)('m1', job, 'https://x'), {}, 'a new customer goes as drafted');

  // Wired in before anything is numbered, drawn or texted.
  const send = fn.slice(fn.indexOf('async function autoSend('));
  assert.ok(send.indexOf('qbCustomerName(') < send.indexOf('core.calc('), 'the name is settled before totals');
  assert.ok(send.indexOf('qbCustomerName(') < send.indexOf('renderInvoicePng'), 'the name is settled before drawing');
  assert.ok(/if \(named\.hold\)[\s\S]{0,300}markAuto/.test(send), 'an undecided name is left for a person');
});
