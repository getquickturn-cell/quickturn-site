/**
 * The application store: all mutable state, plus the actions that change it.
 *
 * Components read from `state` and call actions. They never touch localStorage or the network
 * directly, which is what keeps the views in `components/` small enough to read in one sitting.
 */

import { reactive } from '../vendor/vue.esm-browser.prod.js';
import * as cloud from './cloud.js';
import {
  ageLabel, applyDraft as mergeDraft, matchCustomer, blankJob, blankProfile, blankSettings, calc, compareDraft,
  askableMissing, askSmsText, correctionSummary, csvFor, missingBusiness, readSettings, waitLevel,
  invoiceSmsText, missingRequired, money, normPhone, num, smsPhonesOf, today,
} from './core.js';

const STORE_KEY = 'qt_invoice_v1';
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/**
 * `view` drives the whole UI: 'jobs' is the queue a mechanic's texts land in, 'review' is the one
 * invoice being worked on, 'settings' holds rates and profiles. Three screens, one at a time —
 * the old page showed all seven cards at once, which is what made it unreadable on a phone.
 */
export const state = reactive({
  view: 'jobs',
  profiles: [],
  currentId: null,
  invoices: [],
  draft: blankJob(),
  editingId: null,
  /**
   * The mechanic the open invoice belongs to.
   *
   * Separate from `currentId` on purpose. An invoice is priced by whoever sent the texts behind
   * it, and that must not depend on what the header picker happens to be showing — those two
   * can disagree, and when they did the invoice was repriced at another business's rates with
   * nothing on screen to say so.
   */
  draftProfileId: null,

  /**
   * Which mechanic the queue is showing: 'all', or one mechanic's id.
   *
   * Separate from `currentId`, which is only ever "the mechanic Settings is editing". One
   * control used to mean both, plus the rates on an open invoice, which is why it was unclear
   * what changing it would do.
   */
  queueFilter: 'all',

  /** Which queue tab is open. In the store so deleting an invoice can land you on Invoices. */
  queueTab: 'waiting',

  inbox: [],
  selectedMessages: [],
  draftMessageIds: [],

  /**
   * QuickBooks Online connections, keyed by mechanic id, as the quickbooks function reports them.
   * Loaded when Settings or an invoice opens, not at boot: most of the day nobody needs it.
   */
  qbConnections: {},
  qbEnv: '',
  qbLoaded: false,
  qbError: '',
  /** The connect link just made, and for whom. Shown once, never stored. */
  qbLink: '',
  qbLinkFor: '',
  qbBusy: '',
  /** Outcome of the last "Send to QuickBooks", shown under the review buttons. */
  qbMsg: '',
  qbOk: null,
  /** invoice id -> what it is in QuickBooks (qbo_invoice_sync row). */
  qbSync: {},
  /** mechanic id -> { highest, count }: the invoice numbers already used in their QuickBooks. */
  qbNumbers: {},
  /** mechanic id -> [{ name, qboId, email, phone, address }]: their QuickBooks customers. */
  qbCustomers: {},
  /** What happened to the drafted customer name, shown under Bill to: { from, to } once snapped. */
  qbNameFix: null,

  /**
   * What the review screen's message box holds, when somebody has typed in it.
   *
   * Empty means "show the generated ask", so the box follows the job until the moment it is
   * edited and then holds still. Kept in the store rather than the component so switching
   * screens mid-sentence does not throw the sentence away.
   */
  askText: '',

  /**
   * The conversation with this mechanic, newest first, both directions merged.
   *
   * Loaded only when somebody opens the history, not on every review screen: it is a second
   * round trip for something most invoices never need, and the review screen is the one the
   * pilot sits on all day.
   */
  thread: [],
  threadFor: '',
  threadStatus: '',

  photos: [],
  questions: [],
  /**
   * What QuickTurn read from the texts, voice memos included, exactly as Claude received it.
   *
   * Kept because a wrong invoice drafted from a voice memo has two possible causes -- the
   * transcriber misheard, or the model misread a correct transcript -- and without this there
   * is no way to tell them apart. It is also the only way to see that transcription works
   * at all.
   */
  heard: [],
  /**
   * The invoice exactly as the AI produced it, held until the invoice is sent.
   *
   * Kept so the corrections a checker makes can be measured against it. Null when the current
   * draft did not come from the AI, which is the signal not to record anything: a hand-typed
   * invoice has no AI draft to be right or wrong about.
   */
  aiDraft: null,
  /**
   * The current time, updated on a timer.
   *
   * Held in state so "waiting 3h" labels age by themselves. Reading Date.now() inside a computed
   * would not do it: Vue has no way to know the clock moved, so a queue left open would keep
   * showing the age it had when it was opened, which is exactly when it matters least.
   */
  now: Date.now(),

  /**
   * Settings that belong to the team, not to a mechanic: today, whether a new job texts us.
   *
   * Cloud-only on purpose -- never written to localStorage. A switch that decides whether the
   * team gets paged has to mean the same thing in every browser, and a stale local copy pushed
   * back up on the next save would quietly turn the alerts off for everybody.
   */
  settings: blankSettings(),
  /**
   * Whether the settings on screen came from the cloud.
   *
   * Until they have, the controls are disabled. A toggle rendered from the defaults reads "off"
   * whether it is off or merely unread, and flipping it on would write that reading back --
   * which is how an alert list somebody already filled in gets erased by a slow first load.
   */
  settingsLoaded: false,
  settingsError: '',

  signedIn: cloud.signedIn(),
  email: (cloud.currentSession() || {}).email || '',
  configured: cloud.configured,

  busy: '',          // a label while a long action runs, so buttons can disable themselves
  toast: '',
  queueError: '',    // why the selected texts cannot be drafted — stays until it is resolved
  /**
   * Shown in the header only when there is something to act on.
   *
   * It used to narrate success too — "saved", "synced" — which is the state the app is in
   * essentially all the time, so it told you nothing and trained you to ignore the one place a
   * real failure would appear. Success now says nothing; problems persist until they clear.
   */
  cloudStatus: '',
  sendStatus: '',
  /**
   * Whether the last send worked, as a value rather than something read back out of the message.
   *
   * The review screen used to decide green-or-amber by testing whether sendStatus started with
   * "Texted", which quietly tied the colour of the result to the first word of a sentence --
   * rewording the message turned a success amber. Null means nothing has been attempted yet.
   */
  sendOk: null,
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function load() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY)); } catch { /* corrupt */ }

  if (saved && Array.isArray(saved.profiles) && saved.profiles.length) {
    // Spread over a blank profile so a profile saved before a field existed still has it.
    state.profiles = saved.profiles.map((p) => ({ ...blankProfile(p.id || uid()), ...p }));
    state.invoices = Array.isArray(saved.invoices) ? saved.invoices : [];
    state.currentId = saved.currentId;
    state.draft = { ...blankJob(), ...(saved.draft || {}) };
    state.editingId = saved.editingId || null;
    state.draftProfileId = saved.draftProfileId || saved.currentId;
    // A checker who reloads mid-review still has the baseline to be measured against.
    state.aiDraft = saved.aiDraft || null;
  } else {
    state.profiles = [blankProfile(uid())];
    state.currentId = state.profiles[0].id;
    // Set the draft explicitly rather than leaving whatever the module was built with, so that
    // after load() every field of `state` is defined by load() and nothing else.
    state.draft = blankJob(today());
    state.editingId = null;
    state.draftProfileId = state.currentId;
  }

  // Never open on an archived mechanic: a sync from another browser can archive the one this
  // browser had loaded.
  const usable = state.profiles.filter((p) => !p.archived);
  if (!usable.some((p) => p.id === state.currentId)) {
    state.currentId = (usable[0] || state.profiles[0]).id;
  }
}

let toastTimer = null;
export function toast(message) {
  state.toast = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ''; }, 3200);
}

/**
 * Start the clock that ages the waiting labels.
 *
 * Exported rather than started on import: a timer running at module scope would keep the test
 * process alive, and every test file that imports the store would pay for it.
 */
let clockTimer = null;
export function startClock(everyMs = 60000) {
  if (clockTimer) return;
  state.now = Date.now();
  clockTimer = setInterval(() => { state.now = Date.now(); }, everyMs);
}

export function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      profiles: state.profiles, invoices: state.invoices, currentId: state.currentId,
      draft: state.draft, editingId: state.editingId, draftProfileId: state.draftProfileId,
      aiDraft: state.aiDraft,
    }));
  } catch {
    toast('Could not save in this browser. Download a backup to keep your work.');
  }
}

// ---------------------------------------------------------------------------
// Derived values
// ---------------------------------------------------------------------------

export const profile = () =>
  state.profiles.find((p) => p.id === state.currentId) || activeProfiles()[0] || state.profiles[0];
/**
 * The mechanic this invoice bills as. Falls back to the selected one for a draft started from
 * scratch, which has no sender to inherit from.
 */
export const draftProfile = () =>
  state.profiles.find((p) => p.id === state.draftProfileId) || profile();

export const totals = () => calc(draftProfile(), state.draft);
export const missing = () => missingRequired(state.draft);

/** Whether the draft holds anything a person typed or the AI found. */
export const draftHasContent = () => {
  const j = state.draft;
  const text = (v) => !!String(v || '').trim();
  return text(j.billTo) || text(j.work) || text(j.po) || text(j.unit) || text(j.vehicle)
    || num(j.laborHours) || num(j.driveHours) || j.roadCall || j.afterHours
    || (j.parts || []).some((p) => text(p.desc) || num(p.cost))
    || (j.extras || []).some((x) => text(x.desc) || num(x.amount));
};

/**
 * What is wrong beyond the job fields: the business sending the invoice, and whether there is
 * anything to bill at all.
 */
export function missingDetails() {
  const gaps = missingBusiness(draftProfile());

  // A rate left at zero prices its line at zero and the invoice still looks finished -- correct
  // layout, real line items, nothing owed. Checked only once the job itself is complete, so an
  // invoice that is merely unfinished does not also get told it bills nothing.
  if (!missing().length && totals().total <= 0) {
    gaps.push('something to bill \u2014 every line prices to $0, so check the rates in Settings');
  }
  return gaps;
}

/** The invoice being edited, or a preview-only stand-in for an unsaved draft. */
export const currentInvoice = () => {
  const saved = state.editingId && state.invoices.find((i) => i.id === state.editingId);
  if (saved) return saved;
  return {
    id: 'draft', profileId: draftProfile().id, number: nextNumber(),
    job: state.draft, status: 'Draft', total: totals().total,
  };
};

/**
 * The next invoice number.
 *
 * Takes the highest of the profile's counter and every number already used by that mechanic. The
 * old page trusted the counter alone, so after a cloud pull brought in invoices numbered above it,
 * the next save reused a number that was already on a customer's invoice.
 */
export function nextNumber() {
  const p = draftProfile();
  const used = state.invoices
    .filter((i) => i.profileId === p.id)
    .map((i) => num(i.number));
  // Past their highest QuickBooks number too, when it's known: invoices made there by hand.
  const qb = num(state.qbNumbers[p.id]?.highest);
  return Math.max(num(p.nextNumber) || 1001, ...used.map((n) => n + 1), qb ? qb + 1 : 0, 0) || 1001;
}

/**
 * The inbox split by what has happened to each message.
 *
 * `waiting` is work to do, `archived` is what someone dismissed, and `messagesFor` finds the
 * texts behind a finished invoice — which is how the team answers "where did this number come
 * from" weeks later, without going to the database.
 */
/**
 * Mechanics still in use, and those put away. Nothing is removed, so every invoice, rate and
 * phone number of an archived mechanic survives and comes back intact when they do.
 */
export const activeProfiles = () => state.profiles.filter((p) => !p.archived);
export const archivedProfiles = () => state.profiles.filter((p) => p.archived);

/**
 * Texts from an unrecognised number have no mechanic, so they appear only under "All
 * mechanics" — which is the default, and the view where a new mechanic's first text has to be
 * noticed.
 */
/**
 * Which mechanic a text belongs to.
 *
 * Prefers the stored link, falls back to matching the sending number against the profiles. That
 * fallback is what makes a number added to Settings today pick up the texts it sent yesterday --
 * the stored link is only ever as good as what was known when the text arrived.
 */
export function mechanicIdFor(m) {
  if (m.mechanic_id && state.profiles.some((p) => p.id === m.mechanic_id)) return m.mechanic_id;
  const from = normPhone(m.from_phone);
  if (!from) return null;
  const match = state.profiles.find((p) => smsPhonesOf(p).includes(from));
  return match ? match.id : null;
}

const inFilter = (m) => state.queueFilter === 'all' || mechanicIdFor(m) === state.queueFilter;

/**
 * A text marked used that belongs to no invoice.
 *
 * `inbound_messages.invoice_id` is `on delete set null`, so deleting an invoice nulls the link
 * and leaves the status alone — the text then matched no tab at all and vanished. A failed link
 * write after saving lands in the same state. Either way it is unfinished work, so it belongs
 * back in the queue rather than nowhere.
 */
const isOrphan = (m) => m.status === 'used' && !m.invoice_id;

export const waitingMessages = () =>
  state.inbox.filter((m) => (m.status === 'new' || isOrphan(m)) && inFilter(m));

/**
 * Every waiting job, ignoring the mechanic filter.
 *
 * The filter is for looking at one mechanic's work; it must not decide whether an alert fires.
 * Filtered to Danny's jobs, a queue would otherwise cheerfully report nothing waiting while one
 * of Aaron's had been sitting for six hours.
 */
export const allWaiting = () =>
  state.inbox.filter((m) => m.status === 'new' || isOrphan(m));

/** How much is waiting and how long the worst of it has been there. */
export function waitingStats() {
  const msgs = allWaiting();
  let oldest = null;
  let late = 0;
  let warn = 0;

  for (const m of msgs) {
    const at = Date.parse(m.received_at);
    if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at;

    const level = waitLevel(m.received_at, state.now);
    if (level === 'late') late += 1;
    else if (level === 'warn') warn += 1;
  }

  return {
    count: msgs.length,
    late,
    warn,
    oldestLabel: oldest === null ? '' : ageLabel(new Date(oldest).toISOString(), state.now),
  };
}
export const archivedMessages = () => state.inbox.filter((m) => m.status === 'ignored' && inFilter(m));
export const messagesFor = (invoiceId) =>
  state.inbox.filter((m) => m.status === 'used' && m.invoice_id === invoiceId);

/**
 * Invoices for whichever mechanic the queue is filtered to, newest first.
 *
 * Showing all of them at once is only safe because an invoice now carries its own mechanic —
 * opening one prices it at that mechanic's rates rather than whoever is selected.
 */
export const invoicesInView = () =>
  state.invoices
    .filter((i) => state.queueFilter === 'all' || i.profileId === state.queueFilter)
    .slice()
    // Drafts first: they are work still owed. A sent invoice is history, and burying today's
    // unfinished one under last week's finished ones is the wrong way round.
    .sort((a, b) => sentRank(a) - sentRank(b) || num(b.number) - num(a.number));

const sentRank = (inv) => (inv.status === 'Sent' ? 1 : 0);

// ---------------------------------------------------------------------------
// Cloud plumbing
// ---------------------------------------------------------------------------

let pendingRetry = false;

async function guard(label, fn) {
  if (!state.signedIn) return;
  try {
    await fn();
    // Nothing on success, not even a flash of "saving…": these fire on a debounced keystroke
    // and the flicker is the noise the status line is meant to cut through.
    state.cloudStatus = '';
    pendingRetry = false;
  } catch (err) {
    console.error(label, err);
    state.cloudStatus = 'Not saved to the cloud — retrying';
    pendingRetry = true;
  }
}

const mechTimers = {};
/** Rates change keystroke by keystroke; debounce so typing a labor rate is one request, not five. */
function queueMechanic(p) {
  if (!state.signedIn || !p) return;
  clearTimeout(mechTimers[p.id]);
  mechTimers[p.id] = setTimeout(() => guard('mechanic', () => cloud.saveMechanic(p)), 700);
}

/**
 * When a profile field was last edited.
 *
 * A pull replaces `state.profiles` wholesale with the cloud's copy. Doing that between a
 * keystroke and the 700ms debounced save would throw away the characters just typed and make
 * the field jump, so the poll leaves profiles alone while someone is still typing.
 */
let lastProfileEdit = 0;

export function touchProfile() {
  lastProfileEdit = Date.now();
  persist();
  queueMechanic(profile());
}

/**
 * Hold a fast action long enough to be seen.
 *
 * These requests usually return in well under a tenth of a second, which looks exactly like
 * nothing happening. One helper so the spinners on Refresh and Sync cannot drift apart.
 */
export const SPIN_MS = 450;

/** How long after a keystroke a background pull holds off replacing profiles. */
const EDIT_GRACE_MS = 5000;

export async function atLeast(ms, work) {
  const startedAt = Date.now();
  try {
    return await work();
  } finally {
    const remaining = ms - (Date.now() - startedAt);
    if (remaining > 0) await new Promise((done) => setTimeout(done, remaining));
  }
}

/**
 * Pull everything down from the cloud and merge.
 *
 * Runs on boot and then on the background poll, so one person's invoice edits reach the others
 * without anyone pressing anything. There used to be a Sync button for this; a button is the
 * wrong answer to "the data is stale", because it only helps the person who thought to press it.
 */
export async function syncNow() {
  if (!state.signedIn) return;

  try {
    const result = await cloud.pull(state);
    state.cloudStatus = '';
    if (!result.uploaded && result.profiles) {
      state.profiles = result.profiles;
      state.invoices = result.invoices;
      if (!activeProfiles().some((p) => p.id === state.currentId)) {
        state.currentId = (activeProfiles()[0] || state.profiles[0]).id;
      }
      if (state.editingId && !state.invoices.some((i) => i.id === state.editingId)) {
        state.editingId = null;
      }
      persist();
    }
    await refreshInbox();
    await refreshSettings();
  } catch (err) {
    console.error(err);
    state.cloudStatus = 'Offline — saved in this browser only';
  }
}

export async function refreshInbox() {
  if (!state.signedIn) return;
  try {
    state.inbox = (await cloud.loadInbox()) || [];
    await adoptOrphanedTexts();
    await transcribeWaiting();
    await foldInReply();
  } catch (err) {
    console.error('inbox', err);
  }
}

/**
 * Put the words on a voice memo that is still waiting, before anybody drafts it.
 *
 * Transcription used to happen during drafting and nowhere else, so a memo in the queue showed
 * nothing at all -- and that is the moment the words matter most. Whoever is working the queue
 * has to know whose job it is, whether it is a job, and whether it is urgent, and without a
 * transcript the only way to find out was to draft it: a paid AI call and an invoice created
 * for what might be "running late today".
 *
 * Only what is actually on screen: waiting memos, oldest first, a few at a time. The queue
 * refreshes every minute, so the rest arrive on the next pass rather than all at once. Nothing
 * here is awaited by the caller in a way that can break the queue -- the cloud call swallows
 * its own failures and hands back an empty list.
 */
/**
 * Which waiting memos still have no words. Exported so the choice can be tested without a cloud.
 *
 * `status === 'new'` is the whole point: a memo already drafted or archived has either been
 * dealt with or deliberately set aside, and paying to transcribe it would buy nothing.
 */
export function memosNeedingWords(limit = 3) {
  const hasVoice = (m) => (m.media || []).some((x) => {
    const t = String(x.content_type || '');
    return t.startsWith('audio/') || t === 'video/3gpp' || t === 'video/mp4';
  });

  return state.inbox
    .filter((m) => m.status === 'new'
      && !String(m.transcript || '').trim()
      && hasVoice(m))
    .sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)))
    .slice(0, limit);
}

async function transcribeWaiting() {
  if (!state.configured) return;

  const need = memosNeedingWords();
  if (!need.length) return;

  const done = await cloud.transcribeWaiting(need.map((m) => m.id));
  for (const { id, transcript } of done) {
    const row = state.inbox.find((m) => m.id === id);
    // Written onto the row the screen is already reading, so the words appear without waiting
    // for another round trip to the queue.
    if (row && transcript) row.transcript = transcript;
  }
}

/**
 * The first unsent invoice with an answer waiting on it, or null.
 *
 * "An answer" is any text from that mechanic that arrived after we asked. Deliberately not
 * cleverer than that: the alternative is guessing whether a text is an answer or a new job, and
 * guessing wrong in the quiet direction leaves a mechanic who did reply being asked again.
 * Guessing wrong the other way costs a field that was already empty being filled from the wrong
 * job, which shows on a screen a person is checking anyway.
 */
export function replyWaiting() {
  for (const inv of state.invoices) {
    if (inv.status === 'Sent') continue;

    const own = messagesFor(inv.id);
    // The newest ask on this invoice. ISO strings sort correctly, which is why this can be a
    // plain sort rather than a date comparison.
    const asked = own.map((m) => m.asked_at).filter(Boolean).sort().pop();
    if (!asked) continue;

    const mechanicId = own.find((m) => m.mechanic_id)?.mechanic_id;
    if (!mechanicId) continue;

    const askedMs = Date.parse(asked);
    const reply = state.inbox.find((m) => m.status === 'new'
      && m.mechanic_id === mechanicId
      && Date.parse(m.received_at) > askedMs);
    if (reply) return { inv, reply };
  }
  return null;
}

/**
 * Fold a mechanic's answer into the invoice it answers.
 *
 * Asking stamped asked_at on the texts behind an invoice. Anything that mechanic sends afterwards,
 * while the invoice is still unsent, is attached to it and run back through the drafting model --
 * and what comes out fills only the fields still empty. `applyDraft` has always worked that way,
 * and that is what makes doing this without a confirmation safe: it cannot overwrite a correction
 * somebody typed, only fill a blank.
 *
 * One per refresh, and the reply is attached before the model is called. The refresh runs on a
 * timer, so a failure that left the reply sitting on the waiting board would be paid for again
 * every minute. Attached, it is under the invoice where a person can read it even if the model
 * never works at all.
 */
async function foldInReply() {
  // `state.busy` is the re-entry guard: the poll and a human can both land here, and two drafts
  // of the same job at once would bill twice to no purpose.
  if (!state.signedIn || !state.configured || state.busy) return;

  const found = replyWaiting();
  if (!found) return;
  const { inv, reply } = found;

  state.busy = 'draft';
  try {
    // Claim it locally and in the cloud before spending anything on it.
    for (const m of state.inbox) {
      if (m.id === reply.id) { m.status = 'used'; m.invoice_id = inv.id; }
    }
    await guard('invoice', () => cloud.useMessages([reply.id], inv.id));

    const res = await cloud.draft({ messageIds: messagesFor(inv.id).map((m) => m.id) });
    if (!res.ok) {
      state.sendOk = false;
      state.sendStatus = 'A reply came in, but QuickTurn could not read it. '
        + 'It is attached to this invoice.';
      return;
    }

    // The open draft is a copy of the stored job, not the same object (see openInvoice), so
    // which one to fill depends on whether somebody is looking at this invoice right now.
    const open = state.editingId === inv.id;
    const target = open ? state.draft : inv.job;
    const before = missingRequired(target);
    const merged = mergeDraft(target, res.draft).job;
    const filled = before.filter((b) => !missingRequired(merged).includes(b));

    if (open) {
      Object.assign(state.draft, merged);
      saveInvoice();
    } else {
      inv.job = merged;
      const p = state.profiles.find((x) => x.id === inv.profileId);
      if (p) inv.total = calc(p, merged).total;
      persist();
      await guard('invoice', () => cloud.saveInvoice(inv, null));
    }

    state.sendOk = true;
    state.sendStatus = filled.length
      ? `The mechanic answered. Filled in ${filled.join(', ')}.`
      : 'The mechanic replied, but it did not answer what was missing. Their text is attached.';
  } catch (err) {
    console.error('fold-in', err);
  } finally {
    state.busy = '';
  }
}

/**
 * When the team settings were last typed into.
 *
 * Same reason the profile has one: the background poll runs every minute, and replacing the
 * numbers wholesale between a keystroke and the debounced save would throw away the digits just
 * typed. A half-entered number is not worth protecting; a list the poll keeps resetting is
 * unfillable.
 */
let lastSettingsEdit = 0;

/**
 * Pull the team settings down.
 *
 * A failure leaves `settingsLoaded` false, so Settings disables the controls and says why rather
 * than showing defaults that look like real values. The most likely failure is the one that
 * cannot be seen from the browser: `app_settings` not created yet, because the schema change was
 * never pasted into Supabase.
 */
export async function refreshSettings() {
  if (!state.signedIn) return;
  if (Date.now() - lastSettingsEdit < EDIT_GRACE_MS) return;
  try {
    state.settings = readSettings(await cloud.loadSettings());
    state.settingsLoaded = true;
    state.settingsError = '';
  } catch (err) {
    console.error('settings', err);
    state.settingsError = 'Could not read the team settings. If this is new, the app_settings '
      + 'table may not exist yet — run supabase/schema.sql.';
  }
}

const settingsTimers = { save: null };
/** Debounced, because the alert numbers are typed a digit at a time. */
export function touchSettings() {
  lastSettingsEdit = Date.now();
  clearTimeout(settingsTimers.save);
  settingsTimers.save = setTimeout(
    () => guard('settings', () => cloud.saveSettings(state.settings)), 700,
  );
}

/**
 * Autopilot's switch carries the ask switch with it.
 *
 * Not cosmetic. finishAuto() texts the mechanic whenever a required field is missing and never
 * looks at the ask setting, so autopilot has always asked -- leaving the ask toggle off while
 * autopilot ran showed the team a screen that disagreed with what the robot was doing.
 *
 * Only one direction. Turning autopilot back off leaves asking on, because somebody who wants
 * the asking without the sending should not have to switch it on again.
 */
export function touchAutoPilot() {
  if (state.settings.autoPilot) state.settings.autoAskMissing = true;
  touchSettings();
}

export function addNotifyNumber() {
  state.settings.notifyNumbers.push('');
  // No save: an empty row is a place to type, not a setting. Saved by the first keystroke.
  lastSettingsEdit = Date.now();
}

export function removeNotifyNumber(i) {
  state.settings.notifyNumbers.splice(i, 1);
  touchSettings();
}

/**
 * Write the mechanic back onto texts that arrived before their number was known.
 *
 * Without this the view could group them correctly while drafting still refused: that guard
 * requires a real mechanic on the message, and would not find one. A no-op once there is
 * nothing left to adopt, which is the normal case.
 */
async function adoptOrphanedTexts() {
  const byMechanic = new Map();
  for (const m of state.inbox) {
    if (m.mechanic_id) continue;
    const id = mechanicIdFor(m);
    if (!id) continue;
    if (!byMechanic.has(id)) byMechanic.set(id, []);
    byMechanic.get(id).push(m);
  }
  if (!byMechanic.size) return;

  for (const [mechanicId, messages] of byMechanic) {
    const ids = messages.map((m) => m.id);
    await guard('adopt', () => cloud.setMessageMechanic(ids, mechanicId));
    for (const m of messages) m.mechanic_id = mechanicId;
  }
}

// ---------------------------------------------------------------------------
// Auth actions
// ---------------------------------------------------------------------------

cloud.onSessionChange((session) => {
  state.signedIn = cloud.signedIn();
  state.email = (session || {}).email || '';
  if (!state.signedIn) {
    state.inbox = [];
    state.cloudStatus = '';
  }
});

export const requestCode = (email) => cloud.requestCode(email);

export async function verifyCode(email, code) {
  const result = await cloud.verifyCode(email, code);
  if (result.ok) {
    toast('Signed in');
    await syncNow();
  }
  return result;
}

export function signOut() {
  cloud.signOut();
  // Back to the queue, so signing out from Settings does not leave that screen behind the
  // sign-in card — and so the next sign-in lands somewhere sensible.
  state.view = 'jobs';
  toast('Signed out');
}

// ---------------------------------------------------------------------------
// Invoice actions
// ---------------------------------------------------------------------------

/** Start a blank invoice. Clears the AI context so the next draft does not reuse old texts. */
export function startNew() {
  cancelDraftSave();
  state.draft = blankJob(today());
  state.draftProfileId = state.currentId;
  state.editingId = null;
  state.photos = [];
  state.questions = [];
  state.heard = [];
  state.aiDraft = null;
  state.draftMessageIds = [];
  state.selectedMessages = [];
  state.askText = '';
  state.sendStatus = '';
  state.sendOk = null;
  state.qbMsg = '';
  state.qbOk = null;
  state.qbNameFix = null;
  state.view = 'review';
  persist();
}

/**
 * Start a blank invoice for a named mechanic.
 *
 * A blank invoice has no sender to inherit rates from, so the mechanic has to be stated. The
 * queue's filter is that statement, which is why the button is unavailable under "All".
 */
export function startNewFor(mechanicId) {
  if (mechanicId && mechanicId !== 'all' && state.profiles.some((p) => p.id === mechanicId)) {
    state.currentId = mechanicId;
  }
  startNew();
}

export function openInvoice(id) {
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return;
  cancelDraftSave();
  state.editingId = id;
  state.draft = { ...blankJob(), ...inv.job };
  // The invoice carries its own mechanic. Opening one must not reprice it at whoever happens
  // to be selected, and the header follows so it never contradicts what is on screen.
  state.draftProfileId = inv.profileId;
  if (state.profiles.some((p) => p.id === inv.profileId)) state.currentId = inv.profileId;
  state.questions = [];
  state.heard = [];
  state.aiDraft = null;
  state.photos = [];
  state.sendStatus = '';
  state.sendOk = null;
  state.qbMsg = '';
  state.qbOk = null;
  state.qbNameFix = null;
  state.view = 'review';
  persist();
}

/**
 * Save the draft as an invoice and return it.
 *
 * An already-saved invoice keeps its number — a customer has seen it. Only a new one draws from
 * the counter, and the counter then moves past it.
 */
export function saveInvoice() {
  const p = draftProfile();
  const t = totals();
  let inv;

  if (state.editingId) {
    inv = state.invoices.find((i) => i.id === state.editingId);
    inv.job = { ...state.draft };
    inv.total = t.total;
  } else {
    inv = {
      id: uid(), profileId: p.id, number: nextNumber(), status: 'Draft',
      total: t.total, job: { ...state.draft }, savedAt: new Date().toISOString(),
    };
    state.invoices.unshift(inv);
    state.editingId = inv.id;
    p.nextNumber = inv.number + 1;
  }

  persist();

  // The texts this invoice was drafted from, attached to it now that it has an id.
  const linkIds = state.draftMessageIds.slice();
  state.draftMessageIds = [];

  // Move them locally first, so the queue updates without waiting for the round trip.
  for (const m of state.inbox) {
    if (linkIds.includes(m.id)) { m.status = 'used'; m.invoice_id = inv.id; }
  }

  guard('invoice', async () => {
    await cloud.saveInvoice(inv, p);
    // Only after the invoice row exists. `inbound_messages.invoice_id` is a foreign key to
    // `invoices(id)`, so attaching the texts first is rejected outright -- and the two calls
    // used to be fired together, with the faster one winning. That is why the texts stayed on
    // the waiting board and never showed under the invoice they made.
    if (linkIds.length) await cloud.useMessages(linkIds, inv.id);
  }).then(refreshInbox);

  return inv;
}

/**
 * Save the open invoice shortly after the last keystroke.
 *
 * Long enough not to send a request per character, short enough that closing the laptop loses
 * nothing worth missing. Cancelled whenever the draft changes identity: a timer left running
 * across a switch would write the new job's content into the invoice you just left.
 */
const DRAFT_SAVE_MS = 1200;
let draftSaveTimer = null;

export function cancelDraftSave() {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = null;
}

/** Called on every edit to the invoice: keep it locally now, save it properly in a moment. */
export function touchDraft() {
  persist();
  cancelDraftSave();
  // Nothing on the invoice yet is not worth a row in the list.
  if (!draftHasContent()) return;
  draftSaveTimer = setTimeout(() => { draftSaveTimer = null; saveInvoice(); }, DRAFT_SAVE_MS);
}

/**
 * Leave the review screen, keeping whatever is on it.
 *
 * An unsaved draft used to live only in `state.draft`, so the next job drafted from the queue
 * silently replaced it — half an invoice gone with nothing said. Saving on the way out puts it
 * in the Invoices tab as a Draft, where it can be found and finished.
 */
export function leaveReview() {
  cancelDraftSave();
  if (state.view === 'review' && draftHasContent()) {
    const isNew = !state.editingId;
    const inv = saveInvoice();
    if (isNew) toast(`Kept as draft #${inv.number}`);
  }
  state.view = 'jobs';
}

export function markSent(id) {
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return;
  inv.status = 'Sent';
  persist();
  guard('invoice', () => cloud.saveInvoice(inv, profile()));
}

/**
 * Delete a draft invoice and return the texts behind it to the queue.
 *
 * Only unsent drafts can be deleted, so the job still needs invoicing — the texts are the work,
 * not the invoice. Leaving them attached to a row that no longer exists is how they disappeared.
 */
export function deleteInvoice(id) {
  const freed = messagesFor(id).map((m) => m.id);

  state.invoices = state.invoices.filter((i) => i.id !== id);
  if (state.editingId === id) state.editingId = null;

  // Locally too, so the queue updates without waiting for a round trip.
  for (const m of state.inbox) {
    if (freed.includes(m.id)) { m.status = 'new'; m.invoice_id = null; }
  }
  persist();

  guard('delete', async () => {
    // Free the texts first. If this order were reversed and the second call failed, they would
    // be left pointing at an invoice that no longer exists.
    if (freed.length) await cloud.unarchiveMessages(freed);
    await cloud.remove('invoices', id);
  }).then(refreshInbox);

  toast(freed.length
    ? `Invoice deleted — ${freed.length} text${freed.length > 1 ? 's' : ''} back in the queue`
    : 'Invoice deleted');
}

// ---------------------------------------------------------------------------
// Line-item editing
// ---------------------------------------------------------------------------

export const addPart = () => {
  state.draft.parts.push({ desc: '', qty: 1, cost: '', customerSupplied: false });
  persist();
};
export const removePart = (i) => { state.draft.parts.splice(i, 1); persist(); };
export const addExtra = () => { state.draft.extras.push({ desc: '', amount: '' }); persist(); };
export const removeExtra = (i) => { state.draft.extras.splice(i, 1); persist(); };

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

export function addProfile() {
  const p = blankProfile(uid());
  state.profiles.push(p);
  state.currentId = p.id;
  startNew();
  state.view = 'settings';
  persist();
  queueMechanic(p);
}

/**
 * Archive a mechanic rather than delete them.
 *
 * Deleting used to mean DELETE on the mechanics row — and `invoices.mechanic_id` is declared
 * `on delete cascade`, so it took every invoice that mechanic ever had with it, sent ones
 * included, out of the database entirely. One mis-click on a confirm dialog and a year of
 * billing history was gone from every browser at once.
 *
 * Archiving is a flag on the profile, so the row and all its invoices stay exactly where they
 * are and the mechanic can be brought back whole.
 */
export function archiveProfile(id) {
  if (activeProfiles().length < 2) { toast('Keep at least one active mechanic'); return; }
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;

  p.archived = true;
  if (state.currentId === id) {
    state.currentId = activeProfiles()[0].id;
    startNew();
    state.view = 'settings';
  }
  persist();
  guard('archive', () => cloud.saveMechanic(p));
  toast(`${p.businessName} archived`);
}

export function restoreProfile(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  p.archived = false;
  persist();
  guard('restore', () => cloud.saveMechanic(p));
  toast(`${p.businessName} is back`);
}

/**
 * Switch which mechanic the app is working as.
 *
 * Stays on whatever screen you are on. Changing mechanic is a change of context, not a
 * navigation — being thrown back to the queue from Settings mid-setup means finding your way
 * back to the page you were already on.
 *
 * The draft still resets, because an invoice half-written for one mechanic cannot carry over to
 * another: it would keep the first mechanic's rates, numbering and business details.
 */
export function selectProfile(id) {
  if (id === state.currentId) return;
  const stayOn = state.view;
  state.currentId = id;
  startNew();
  state.view = stayOn;
}

// ---------------------------------------------------------------------------
// AI drafting
// ---------------------------------------------------------------------------

/** Shrink a receipt photo in the browser so the request stays small enough to succeed on LTE. */
export function shrinkPhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1600;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve({
        media_type: 'image/jpeg',
        data: canvas.toDataURL('image/jpeg', 0.82).split(',')[1],
        name: file.name,
      });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}

export async function addPhotos(files) {
  for (const file of [...files].slice(0, 6)) {
    try {
      state.photos.push(await shrinkPhoto(file));
    } catch {
      toast('Could not read ' + file.name);
    }
  }
}

export const removePhoto = (i) => state.photos.splice(i, 1);

/**
 * Draft from whatever context is available: typed notes, attached photos, or selected texts.
 *
 * The draft only fills blanks — see `applyDraft` in core.js. Re-running it after correcting a
 * field will not undo the correction.
 */
export async function draftWithAI(notes = '') {
  if (!state.configured) { toast('QuickTurn AI is not connected in this browser'); return; }
  if (!state.signedIn) { toast('Sign in first'); return; }
  if (!notes.trim() && !state.photos.length && !state.draftMessageIds.length) {
    toast('Add job notes, a photo, or pick a text first');
    return;
  }

  state.busy = 'draft';
  state.sendStatus = '';
  state.sendOk = null;
  state.qbMsg = '';
  state.qbOk = null;
  state.qbNameFix = null;
  try {
    const result = await cloud.draft({
      notes, images: state.photos, messageIds: state.draftMessageIds,
    });
    if (!result.ok) {
      state.heard = result.heard || [];
      toast(result.error);
      return;
    }

    const merged = mergeDraft(state.draft, result.draft);
    state.draft = merged.job;
    state.questions = merged.questions;
    state.heard = result.heard || [];

    // The baseline: the review screen as it looked before anybody touched it. Deep-copied,
    // because state.draft is reactive and about to be edited in place -- a reference here would
    // quietly become the corrected invoice and every field would measure as correct.
    state.aiDraft = {
      job: JSON.parse(JSON.stringify(merged.job)),
      heard: result.heard || [],
      source: state.draftMessageIds.length ? (notes.trim() ? 'mixed' : 'texts') : 'typed',
    };
    // After the baseline on purpose: if the draft misspelled the customer, that is a miss by the
    // draft, and the accuracy numbers should count it as one.
    await matchDraftCustomer();
    persist();
    state.view = 'review';
    toast(merged.questions.length
      ? 'Drafted — ' + merged.questions.length + ' thing(s) to confirm'
      : 'Drafted — check every line');

    // Pick up what drafting just wrote to the texts themselves -- the transcript above all.
    //
    // A voice memo is transcribed during drafting and nowhere else, and the words are saved
    // onto the message row by the function. The copy of that row in this browser was loaded
    // before any of that happened, so it still says there is no transcript. Both the queue and
    // the review screen read those rows, so neither showed what the memo said until the
    // sixty-second poll happened to come round -- which made it look intermittent rather than
    // broken, and left the one check on a misheard number invisible exactly when it is needed.
    //
    // Deliberately last, and deliberately not fatal: the draft is already on screen, and a
    // failure here must not turn a finished draft into an error. `state.busy` is still 'draft'
    // until the finally below, which is what keeps the reply fold-in inside this refresh from
    // starting a second AI call on top of the one that just finished.
    try {
      await refreshInbox();
    } catch (err) {
      console.error('transcript refresh', err);
    }
  } catch (err) {
    console.error(err);
    toast('Could not reach QuickTurn AI. Check your connection.');
  } finally {
    state.busy = '';
  }
}

/** Draft from the texts checked in the queue, switching mechanic if the texts identify one. */
export async function draftFromSelected() {
  state.queueError = '';
  if (!state.selectedMessages.length) { toast('Check the texts for one job first'); return; }

  const messages = state.inbox.filter((m) => state.selectedMessages.includes(m.id));

  /**
   * Which mechanic these texts came from decides the rates the job is billed at, so it has to be
   * exactly one known mechanic. The previous version guessed — it took the first non-null
   * mechanic_id and carried on regardless, which priced the job at whoever happened to be
   * selected in three separate cases. Wrong rates on a customer's invoice are not recoverable
   * once it has been sent, so each case now stops and says what to do.
   */
  const senders = [...new Set(messages.map((m) => mechanicIdFor(m) || `unknown:${m.from_phone}`))];
  if (senders.length > 1) {
    state.queueError = 'Those texts are from different mechanics. Pick one mechanic’s texts, '
      + 'since one invoice bills one business at their own rates.';
    return;
  }

  const mechanicId = mechanicIdFor(messages[0]);
  if (!mechanicId) {
    state.queueError = `${messages[0].from_phone} isn’t set up as a mechanic yet, so there are `
      + 'no rates to bill this job at. Add that number to a mechanic in Settings, then draft.';
    return;
  }

  // A job started from the queue is always a new job, never merged into whatever was left on
  // screen — applyDraft only fills blanks, so leftovers from a previous job would survive.
  cancelDraftSave();
  state.currentId = mechanicId;
  state.draftProfileId = mechanicId;
  state.draft = blankJob(today());
  state.editingId = null;
  state.draftMessageIds = messages.map((m) => m.id);
  state.photos = [];
  state.questions = [];
  state.heard = [];
  state.aiDraft = null;
  state.sendStatus = '';
  state.sendOk = null;
  state.qbMsg = '';
  state.qbOk = null;
  state.qbNameFix = null;
  await draftWithAI('');
}

export async function ignoreSelected() {
  if (!state.selectedMessages.length) { toast('Check some texts first'); return; }
  const ids = state.selectedMessages.slice();
  state.selectedMessages = [];
  state.queueError = '';
  await guard('ignore', () => cloud.ignoreMessages(ids));
  await refreshInbox();
  toast(`Archived ${ids.length} text${ids.length > 1 ? 's' : ''}`);
}

/** Put archived texts back in the queue. Nothing here is ever deleted, only moved. */
export async function unarchiveSelected() {
  if (!state.selectedMessages.length) { toast('Check some texts first'); return; }
  const ids = state.selectedMessages.slice();
  state.selectedMessages = [];
  state.queueError = '';
  await guard('unarchive', () => cloud.unarchiveMessages(ids));
  await refreshInbox();
  toast(`Moved ${ids.length} text${ids.length > 1 ? 's' : ''} back to the queue`);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

const slug = (s) => String(s || 'quickturn').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Text the invoice image to the mechanic, who forwards it to their own customer.
 *
 * QuickTurn deliberately never holds the customer's phone number — the mechanic owns that
 * relationship, and not holding it keeps QuickTurn out of the consent chain for A2P.
 */
/**
 * Record how much of the AI's draft survived the hand-check.
 *
 * Called once, after a successful text: that is the moment a human has approved the invoice, so
 * state.draft is the corrected truth. Measuring at save time instead would catch a half-finished
 * edit, because the first autosave fires while the checker is still reading.
 *
 * Deliberately silent. A failure here must never surface to whoever is working the queue, and
 * must never fail a send -- the invoice reaching the mechanic is the product; this row is only
 * how we find out what to fix next.
 */
function recordCorrections(inv, profile) {
  const baseline = state.aiDraft;
  if (!baseline) return;          // hand-typed: no AI draft to be right or wrong about
  state.aiDraft = null;           // once per invoice, whatever happens next

  try {
    const rows = compareDraft(baseline.job, inv.job);
    const summary = correctionSummary(rows);
    cloud.saveDraftReview({
      invoice_id: inv.id,
      mechanic_id: profile.id,
      source: baseline.source,
      heard: baseline.heard,
      ai_draft: baseline.job,
      final: inv.job,
      fields: rows,
      changed: summary.changed,
      total_fields: summary.fields,
    }).catch((err) => console.error('Could not record corrections', err));
  } catch (err) {
    console.error('Could not compare the draft', err);
  }
}

/**
 * Text the mechanic what this invoice is still missing.
 *
 * The mirror image of sending: the send button is dead exactly while this one is alive, because
 * an invoice with a gap in it cannot go to a customer but is the only kind worth asking about.
 *
 * It saves first. The invoice has to exist before the reply can be matched back to it, and a
 * mechanic who answers in thirty seconds should not find the job they answered was never kept.
 */
/** Whether the mechanic could answer any of what is missing, ignoring anything typed. */
export const canAskMechanic = () => askableMissing(state.draft).length > 0;

/** What the message box shows until somebody edits it. */
export const suggestedAskText = () => askSmsText(state.draft);

/** What the box is showing right now: the typed text if there is one, else the suggestion. */
export const askMessageText = () => (state.askText || suggestedAskText());

/**
 * The conversation with the mechanic whose invoice is open, newest first.
 *
 * Their texts come from the queue the screen already holds -- `loadInbox` pulls every status, so
 * nothing extra is needed for that half. Ours has to be fetched, and until Dec 12 2026 was never
 * recorded at all, so anything older than that shows their side only. Worth knowing before
 * reading a one-word reply and wondering what it answers.
 */
export async function loadThread() {
  const p = draftProfile();
  const id = p.id;
  if (!id) {
    state.threadStatus = 'No mechanic on this invoice yet.';
    return;
  }
  // Already loaded for this mechanic. Reopening the panel should not re-fetch.
  if (state.threadFor === id && state.thread.length) return;

  state.threadStatus = 'Loading…';
  let sent = [];
  try {
    sent = state.signedIn && state.configured
      ? await cloud.loadOutbound(id, smsPhonesOf(p))
      : [];
  } catch (err) {
    console.error('thread', err);
    state.threadStatus = 'Could not load what QuickTurn sent. Their texts are still below.';
  }

  const theirs = state.inbox
    .filter((m) => m.mechanic_id === id)
    .map((m) => ({
      id: `in-${m.id}`,
      at: m.received_at,
      mine: false,
      // A voice memo has no body at all, so the transcript is the only thing there is to show.
      body: String(m.body || '').trim() || String(m.transcript || '').trim(),
      kind: (m.media || []).length ? 'media' : 'text',
      media: (m.media || []).length,
    }));

  const ours = sent.map((m) => ({
    id: `out-${m.id}`,
    at: m.sent_at,
    mine: true,
    body: String(m.body || '').trim(),
    kind: m.kind || 'ask',
    media: 0,
  }));

  state.thread = [...theirs, ...ours]
    .filter((m) => m.body || m.media)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  state.threadFor = id;
  if (state.threadStatus === 'Loading…') {
    state.threadStatus = state.thread.length ? '' : 'No texts with this mechanic yet.';
  }
}

export async function askMechanicForMissing() {
  const p = draftProfile();

  // Same normalisation and same test as sending -- the function rejects anything that is not
  // E.164, and the profile holds whatever someone typed.
  const to = normPhone(p.textFrom || p.phone);
  if (!/^\+1\d{10}$/.test(to)) {
    state.sendOk = false;
    state.sendStatus = p.textFrom || p.phone
      ? `${p.textFrom || p.phone} is not a 10-digit US mobile number. Fix it in Settings.`
      : 'Add this mechanic’s cell number in Settings first.';
    return;
  }

  // Whatever is in the box, which is the generated ask until somebody edits it. The button is
  // no longer tied to a field being missing: an admin with something to say to a mechanic can
  // say it from here rather than reaching for their own phone.
  const text = askMessageText().trim();
  if (!text) {
    const blockers = missing();
    state.sendOk = false;
    state.sendStatus = blockers.length
      // The only thing left is a price our parser stranded in the description. Texting the
      // mechanic about that asks them to fix our bug; they would send the same words back.
      ? `What is left needs a person, not the mechanic: ${blockers.join(', ')}.`
      : 'Type a message first.';
    return;
  }

  const inv = saveInvoice();
  const ids = state.draftMessageIds.length
    ? state.draftMessageIds.slice()
    : messagesFor(inv.id).map((m) => m.id);

  // Do not ask a mechanic for something they may have already sent.
  //
  // This happened live on Dec 12. A mechanic answered all three gaps at 12:05, their text sat
  // in the queue unattached to the open job, and at 12:07 QuickTurn asked for the same three
  // things again. Being asked twice for what you just sent is the fastest way to teach someone
  // that these texts are not worth reading, and once they stop replying the whole loop is dead.
  //
  // Only the generated ask is blocked. A typed message is someone saying something deliberate
  // to this mechanic, which is the other half of what this box is for, and second-guessing
  // that would make the box useless for anything but the gaps.
  if (!state.askText.trim()) {
    const unread = state.inbox.filter((m) => m.status === 'new'
      && mechanicIdFor(m) === p.id
      && !ids.includes(m.id));
    if (unread.length) {
      state.sendOk = false;
      state.sendStatus = `${p.businessName} has ${unread.length} text`
        + `${unread.length > 1 ? 's' : ''} waiting that ${unread.length > 1 ? 'are' : 'is'} not `
        + 'part of this job, and the answer may already be in there. Check the queue first, or '
        + 'type your own message to send anyway.';
      return;
    }
  }

  state.busy = 'ask';
  state.sendOk = null;
  state.sendStatus = 'Texting the mechanic…';
  try {
    const res = await cloud.askMechanicForMissing({ to, job: inv.job, messageIds: ids, text, mechanicId: p.id });
    if (!res.ok) {
      state.sendOk = false;
      state.sendStatus = res.error;
      return;
    }
    // Back to following the job. A sent message is not a draft any more, and leaving it in the
    // box invites sending it twice.
    state.askText = '';
    // The history is now a message out of date. Clearing the owner forces a reload next
    // time the panel opens rather than showing a thread missing the text just sent.
    state.threadFor = '';
    state.sendOk = true;
    state.sendStatus = `Texted the mechanic: ${res.text}`;
  } catch (err) {
    console.error('ask', err);
    state.sendOk = false;
    state.sendStatus = 'Could not text the mechanic. Try again.';
  } finally {
    state.busy = '';
  }
}

export async function textInvoiceToMechanic(renderPng) {
  const p = draftProfile();

  // E.164, because the function tests /^\+1\d{10}$/ and rejects anything else. The profile holds
  // whatever was typed — "(303) 555-1234" — which strips to ten digits with no country code and
  // failed that test every time. normPhone is the same conversion sms_phone already stores.
  const to = normPhone(p.textFrom || p.phone);
  if (!/^\+1\d{10}$/.test(to)) {
    state.sendOk = false;
    state.sendStatus = p.textFrom || p.phone
      ? `${p.textFrom || p.phone} is not a 10-digit US mobile number. Fix it in Settings.`
      : 'Add this mechanic’s cell number in Settings first.';
    return;
  }

  const blockers = missing();
  if (blockers.length) {
    state.sendOk = false;
    state.sendStatus = 'Fill in ' + blockers.join(', ') + ' before sending.';
    return;
  }

  const gaps = missingDetails();
  if (gaps.length) {
    state.sendOk = false;
    state.sendStatus = `${p.businessName} is missing ${gaps.join(', ')}. Add it in Settings.`;
    return;
  }

  const inv = saveInvoice();
  state.busy = 'send';
  state.sendOk = null;
  state.sendStatus = 'Sending the text and the email…';
  try {
    // Settle the number before the image is drawn, because the number is printed on it and the
    // image is what a customer keeps. Postgres hands out one nobody else can be holding; this is
    // the last moment that can still be done without renumbering something already sent.
    //
    // A null answer means the database could not be reached, and the browser-side number stands.
    // That is exactly what shipped before this existed, so the worst case here is the old
    // behaviour rather than a send that does not happen.
    await clearOfQuickBooks(p, inv);
    const reserved = await cloud.reserveInvoiceNumber(p.id, inv.id, inv.number);
    if (reserved && reserved !== inv.number) {
      console.warn(`Invoice number ${inv.number} was already taken; using ${reserved}`);
      inv.number = reserved;
      if (num(p.nextNumber) <= reserved) p.nextNumber = reserved + 1;
      persist();
    }

    const png = renderPng(p, inv);
    const result = await cloud.sendInvoiceImage({
      to,
      png,
      text: invoiceSmsText(p, inv),
      invoiceId: inv.id,
      mechanicId: p.id,
    });
    if (!result.ok) { state.sendOk = false; state.sendStatus = result.error; return; }
    markSent(inv.id);
    // The thread gained the delivery text, so make the panel fetch again rather than show a
    // history that stops short of the invoice going out.
    state.threadFor = '';
    // Overwritten by emailCsvAndPdf a moment later. Set anyway, so that if the email step
    // throws, the screen still says the invoice itself reached the mechanic.
    state.sendOk = true;
    state.sendStatus = `Invoice texted to ${to}. Sending the email…`;
    toast('Invoice texted');
    recordCorrections(inv, p);

    // Sending to the mechanic is the approval. If they have connected QuickBooks, the invoice
    // goes straight into it now -- that is what the connect page promised them. Before the email,
    // so the email can tell them not to import the CSV as well, which would make a duplicate.
    let qbNote = '';
    let inQuickBooks = false;
    if (qbConnected(p.id)) {
      const r = await pushToQuickBooks(p, inv);
      inQuickBooks = r.ok;
      qbNote = r.ok
        ? ` Added to QuickBooks as invoice #${r.data.docNumber}.`
          + (r.data.totalsMatch ? '' : ` QuickBooks totals ${money(r.data.qboTotal)}, not ${money(r.data.ourTotal)}: check it there.`)
        : ` Not added to QuickBooks: ${r.error}`;
    }

    // The image is forwarded to the customer; the CSV is for the mechanic's own books. Emailed
    // after the text rather than with it, so one failing says so without hiding the other.
    await emailCsvAndPdf(p, inv, png, to, inQuickBooks);
    if (qbNote) state.sendStatus += qbNote;
  } catch (err) {
    console.error(err);
    state.sendOk = false;
    state.sendStatus = 'Could not send. Check your connection and try again.';
  } finally {
    state.busy = '';
  }
}

/**
 * Save the exact image that would be texted.
 *
 * The on-screen invoice is HTML and the texted one is drawn on a canvas -- two renderers that
 * can disagree. This writes the real thing to a file, so "is it readable on a phone" can be
 * answered by opening it on a phone rather than assumed.
 */
export function downloadInvoiceImage(renderPng) {
  const inv = currentInvoice();
  const bytes = Uint8Array.from(atob(renderPng(draftProfile(), inv)), (c) => c.charCodeAt(0));
  const name = `invoice_${inv.number}.png`;

  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);

  toast(`${name} saved — open it on a phone to check it reads`);
}

/**
 * Send the CSV and a PDF to the mechanic's own inbox.
 *
 * Reports its own outcome into sendStatus rather than throwing: the invoice has already reached
 * the mechanic by text at this point, and "it all failed" would be the wrong thing to say.
 */
async function emailCsvAndPdf(p, inv, png, textedTo, inQuickBooks = false) {
  if (!String(p.email || '').trim()) {
    state.sendOk = false;
    state.sendStatus = `Invoice texted to ${textedTo}, but there is no email on file, so the `
      + 'QuickBooks CSV and PDF were not sent. Add an email in Settings.';
    return;
  }

  const result = await cloud.emailInvoice({
    to: p.email.trim(),
    csv: csvFor([inv], () => p),
    png,
    invoiceId: inv.id,
    number: String(inv.number),
    billTo: inv.job.billTo || 'a customer',
    total: money(calc(p, inv.job).total),
    // Decides whether the email tells them to import the CSV or to enter it from the PDF.
    // Blank for anyone set up before this field existed, which the function reads as unknown
    // and answers cautiously.
    // Blanked once the invoice is already in their QuickBooks, so an older draft-invoice that
    // does not know qbSynced falls back to its cautious wording instead of "import straight
    // into QuickBooks", which would make a duplicate.
    qbSalesTax: inQuickBooks ? '' : (p.qbSalesTax || ''),
    // Already created in their QuickBooks directly: the email must not tell them to import it.
    qbSynced: inQuickBooks,
  });

  if (!result.ok) {
    state.sendOk = false;
    state.sendStatus = `Invoice texted to ${textedTo}, but the email failed: ${result.error}`;
    return;
  }
  state.sendOk = true;
  state.sendStatus = result.pdfFailed
    ? `Invoice texted to ${textedTo} and the QuickBooks CSV emailed to ${p.email}. `
      + 'The PDF could not be built, so only the CSV was attached.'
    : `Invoice texted to ${textedTo}, and the QuickBooks CSV and PDF emailed to ${p.email}.`;
}

/** Download the QuickBooks CSV for this one invoice. */
export function downloadCsv() {
  const p = draftProfile();
  const inv = currentInvoice();
  download(`${slug(p.businessName)}_invoice_${inv.number}_quickbooks.csv`,
    csvFor([inv], () => p), 'text/csv');
  toast('QuickBooks CSV downloaded');
}

/** Download every invoice for this mechanic as one CSV. */
export function downloadAllCsv() {
  const p = profile();
  const invs = invoicesForProfile();
  if (!invs.length) { toast('No saved invoices yet'); return; }
  download(`${slug(p.businessName)}_all_invoices_quickbooks.csv`,
    csvFor(invs, () => p), 'text/csv');
  toast('QuickBooks CSV downloaded');
}

export function downloadBackup() {
  download(`quickturn_backup_${today()}.json`, JSON.stringify({
    profiles: state.profiles, invoices: state.invoices, currentId: state.currentId,
  }, null, 2), 'application/json');
  toast('Backup downloaded');
}

export async function restoreBackup(file) {
  try {
    const saved = JSON.parse(await file.text());
    if (!saved.profiles || !saved.profiles.length) throw new Error('not a backup');
    state.profiles = saved.profiles.map((p) => ({ ...blankProfile(p.id || uid()), ...p }));
    state.invoices = Array.isArray(saved.invoices) ? saved.invoices : [];
    state.currentId = state.profiles.some((p) => p.id === saved.currentId)
      ? saved.currentId : state.profiles[0].id;
    startNew();
    persist();
    guard('push', () => cloud.saveAll(state.profiles, state.invoices));
    toast('Backup restored');
  } catch {
    toast('That file is not a QuickTurn backup');
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * Read localStorage and make the state renderable. Synchronous and must run before mount:
 * components read `profile()` during their first render, and there is always a profile after this.
 */
export function init() {
  load();
  persist();
}

/** Everything that touches the network. Safe to run after mount. */
export async function boot() {
  if (state.signedIn && !state.email) cloud.loadEmail();
  if (state.signedIn) await syncNow();

  // Poll while the tab is visible, so a mechanic's text and a teammate's invoice edits both
  // appear without a reload.
  setInterval(() => {
    if (!state.signedIn || document.hidden) return;

    // Mid-edit, take the inbox only: a full pull would replace the profile being typed into.
    if (Date.now() - lastProfileEdit < EDIT_GRACE_MS) refreshInbox();
    else syncNow();

    if (pendingRetry) guard('push', () => cloud.saveAll(state.profiles, state.invoices));
  }, 60000);
}

// ---------------------------------------------------------------------------
// QuickBooks Online
// ---------------------------------------------------------------------------

/** Ask which mechanics have QuickBooks connected. Quietly does nothing when signed out. */
export async function loadQuickBooks() {
  if (!state.signedIn) return;
  const { ok, data } = await cloud.qbStatus();
  state.qbLoaded = true;
  if (!ok) { state.qbError = data.error || 'Could not check QuickBooks.'; return; }
  const byMechanic = {};
  for (const c of data.connections || []) byMechanic[c.mechanic_id] = c;
  state.qbConnections = byMechanic;
  state.qbEnv = data.env || '';
  state.qbError = '';
}

export const qbConnectionFor = (mechanicId) => state.qbConnections[mechanicId] || null;

/** Connected and usable: a connection that needs reconnecting does not count. */
export function qbConnected(mechanicId) {
  const c = qbConnectionFor(mechanicId);
  return !!c && !c.needs_reconnect;
}

/** Make a one-time connect link for this mechanic. */
export async function makeQuickBooksLink(mechanicId) {
  state.qbBusy = 'link';
  state.qbLink = '';
  try {
    const { ok, data } = await cloud.qbLink(mechanicId);
    if (!ok || !data.url) { toast(data.error || 'Could not make a QuickBooks link'); return ''; }
    state.qbLink = data.url;
    state.qbLinkFor = mechanicId;
    return data.url;
  } finally {
    state.qbBusy = '';
  }
}

export async function disconnectQuickBooks(mechanicId) {
  state.qbBusy = 'disconnect';
  try {
    const { ok, data } = await cloud.qbDisconnect(mechanicId);
    if (!ok) { toast(data.error || 'Could not disconnect QuickBooks'); return; }
    state.qbLink = '';
    toast('QuickBooks disconnected');
    await loadQuickBooks();
  } finally {
    state.qbBusy = '';
  }
}

/**
 * Skip past invoice numbers the mechanic (or their bookkeeper) used by hand in QuickBooks.
 *
 * A bookkeeper who makes one invoice in twenty herself takes the number QuickTurn was about to
 * use. Just before an invoice gets its final number -- before the image a customer keeps is drawn,
 * or before it goes into QuickBooks -- read their highest number again and move past it.
 * Never renumbers an invoice a customer already has, or one already in QuickBooks.
 */
async function clearOfQuickBooks(p, inv) {
  if (!qbConnected(p.id) || inv.status === 'Sent') return;
  try {
    await loadQbSync(inv.id);
    if (state.qbSync[inv.id]) return;
    await loadQbNumbers(p.id);
  } catch (err) {
    console.error(err);
    return;
  }
  const highest = num(state.qbNumbers[p.id]?.highest);
  if (!highest || num(inv.number) > highest) return;
  const was = inv.number;
  inv.number = highest + 1;
  if (num(p.nextNumber) <= inv.number) p.nextNumber = inv.number + 1;
  persist();
  touchProfile();
  toast(`#${was} is already used in QuickBooks, so this invoice is #${inv.number}`);
}

/** Load what this invoice already is in QuickBooks, for the line under the review buttons. */
export async function loadQbSync(invoiceId) {
  if (!invoiceId || !state.signedIn) return;
  const row = await cloud.qbSyncFor(invoiceId);
  if (row) state.qbSync[invoiceId] = row;
}

/**
 * Create (or update) one invoice in the mechanic's QuickBooks.
 *
 * Saves the cloud copy first and waits for it: the function prices the invoice from the database,
 * not from this screen, and saveInvoice() only queues its upload.
 */
async function pushToQuickBooks(p, inv) {
  try {
    await cloud.saveInvoice(inv, p);
    const { ok, data } = await cloud.qbSendInvoice(inv.id);
    if (!ok) {
      if (data.reconnect) loadQuickBooks();
      return { ok: false, error: data.error || 'QuickBooks did not accept it.' };
    }
    state.qbSync[inv.id] = {
      invoice_id: inv.id, qbo_doc: data.docNumber, qbo_total: data.qboTotal,
      our_total: data.ourTotal, synced_at: new Date().toISOString(),
    };
    return { ok: true, data };
  } catch (err) {
    console.error(err);
    return { ok: false, error: 'Could not reach QuickBooks. Check your connection and try again.' };
  }
}

/** The "Send to QuickBooks" button on the review screen. */
export async function sendToQuickBooks() {
  const p = draftProfile();
  if (!qbConnected(p.id)) {
    state.qbOk = false;
    state.qbMsg = `${p.businessName} has not connected QuickBooks yet. Connect it in Settings.`;
    return;
  }
  const blockers = missing();
  if (blockers.length) {
    state.qbOk = false;
    state.qbMsg = 'Fill in ' + blockers.join(', ') + ' before sending to QuickBooks.';
    return;
  }

  const inv = saveInvoice();
  state.qbBusy = 'send';
  state.qbOk = null;
  state.qbMsg = 'Sending to QuickBooks…';
  try {
    await clearOfQuickBooks(p, inv);
    const r = await pushToQuickBooks(p, inv);
    if (!r.ok) { state.qbOk = false; state.qbMsg = r.error; return; }
    const d = r.data;
    const company = qbConnectionFor(p.id)?.company_name || 'QuickBooks';
    state.qbOk = !!d.totalsMatch;
    state.qbMsg = (d.updated ? 'Updated' : 'Added') + ` in ${company} as invoice #${d.docNumber}, ${money(d.qboTotal)}.`
      + (d.totalsMatch ? '' : ` QuickTurn says ${money(d.ourTotal)}, so check the tax in QuickBooks.`);
    toast(d.updated ? 'Updated in QuickBooks' : 'Added to QuickBooks');
  } finally {
    state.qbBusy = '';
  }
}

/** Read the highest invoice number in this mechanic's QuickBooks, for the duplicate-number check. */
export async function loadQbNumbers(mechanicId) {
  if (!state.signedIn || !qbConnected(mechanicId)) return;
  const { ok, data } = await cloud.qbNumbers(mechanicId);
  if (ok) state.qbNumbers[mechanicId] = { highest: num(data.highest), count: num(data.count) };
}

/** The next number QuickTurn will give this mechanic's invoices (same rule as nextNumber()). */
export function nextNumberFor(p) {
  const used = state.invoices.filter((i) => i.profileId === p.id).map((i) => num(i.number));
  // Past their highest QuickBooks number too, when it's known: invoices made there by hand.
  const qb = num(state.qbNumbers[p.id]?.highest);
  return Math.max(num(p.nextNumber) || 1001, ...used.map((n) => n + 1), qb ? qb + 1 : 0, 0) || 1001;
}

/**
 * Carry on from their QuickBooks numbering, so QuickTurn never hands a customer an invoice number
 * that is already in the mechanic's books. Only ever moves the counter up.
 */
export function continueQuickBooksNumbering(p) {
  const highest = state.qbNumbers[p.id]?.highest || 0;
  if (highest + 1 <= nextNumberFor(p)) return;
  p.nextNumber = highest + 1;
  touchProfile();
  toast(`Next QuickTurn invoice will be #${highest + 1}`);
}

// ---------------------------------------------------------------------------
// The mechanic's QuickBooks customers
// ---------------------------------------------------------------------------

const CUSTOMERS_FRESH_MS = 6 * 60 * 60 * 1000;

/**
 * Load the copy of this mechanic's QuickBooks customers, refreshing it from QuickBooks first when
 * it has never been pulled or is more than six hours old. Quietly does nothing when they have not
 * connected QuickBooks: matching is a help, never a step anyone has to wait on.
 */
export async function loadQbCustomers(mechanicId, { force = false } = {}) {
  if (!state.signedIn || !mechanicId || !qbConnected(mechanicId)) return [];
  const conn = qbConnectionFor(mechanicId);
  const synced = Date.parse(conn?.customers_synced_at || '') || 0;
  if (force || Date.now() - synced > CUSTOMERS_FRESH_MS) {
    const { ok, data } = await cloud.qbRefreshCustomers(mechanicId);
    if (ok && conn) conn.customers_synced_at = data.syncedAt;
  }
  const rows = await cloud.qbCustomerList(mechanicId);
  state.qbCustomers[mechanicId] = rows.map((r) => ({
    name: r.display_name, qboId: r.qbo_id, company: r.company_name || '',
    email: r.email || '', phone: r.phone || '', address: r.bill_address || '',
  }));
  return state.qbCustomers[mechanicId];
}

/** How the current Bill to stands against this mechanic's QuickBooks customers. */
export function draftCustomerMatch() {
  const p = draftProfile();
  return matchCustomer(state.draft.billTo, state.qbCustomers[p.id]);
}

/**
 * Right after a draft: spell the customer the way the mechanic's QuickBooks does.
 * An exact match (case, punctuation, LLC aside) takes their spelling silently. A clear near-match
 * ("Bright Landscaping" -> "Bryt Landscaping") is switched too, but said so on screen with an
 * undo, because a person checks every invoice and should see what changed. Anything less sure is
 * left as drafted, with suggestions under the field.
 */
export async function matchDraftCustomer() {
  state.qbNameFix = null;
  const p = draftProfile();
  // Drafting starts from the queue, which never asks about QuickBooks: ask now if nobody has.
  if (!state.qbLoaded) { try { await loadQuickBooks(); } catch (err) { console.warn(err); } }
  if (!qbConnected(p.id)) return;
  if (!state.qbCustomers[p.id]) {
    try { await loadQbCustomers(p.id); } catch (err) { console.warn(err); return; }
  }
  const m = draftCustomerMatch();
  if (m.kind === 'exact' || m.kind === 'close') {
    const from = state.draft.billTo;
    useQbCustomer(m.customer, { quiet: m.kind === 'exact' });
    if (m.kind === 'close') state.qbNameFix = { from, to: m.customer.name };
  }
}

/** Put a QuickBooks customer on the draft: their exact name, and their address if ours is empty. */
export function useQbCustomer(c, { quiet = false } = {}) {
  if (!c) return;
  if (!quiet) state.qbNameFix = { from: state.draft.billTo, to: c.name };
  state.draft.billTo = c.name;
  if (!String(state.draft.billAddress || '').trim() && c.address) state.draft.billAddress = c.address;
  touchDraft();
}

/** Put back the name as it was drafted. */
export function undoQbNameFix() {
  if (!state.qbNameFix) return;
  state.draft.billTo = state.qbNameFix.from;
  state.qbNameFix = null;
  touchDraft();
}
