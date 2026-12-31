/**
 * All of the dialer's state, and every action. Components read `state` and call these; they never
 * fetch or persist on their own -- the same rule as the invoice app's store.
 */

import { reactive } from '../../app/vendor/vue.esm-browser.prod.js';
import * as cloud from './cloud.js';
import { cloneScript, localYmd, mergeQueue, savedMessage } from './core.js';

export const state = reactive({
  configured: cloud.configured,
  signedIn: cloud.signedIn(),

  /** { name, email, role, dailyGoal } once the server has said who this is. */
  me: null,
  /** Why the dialer cannot be used by this login, when the server refused it. */
  blocked: '',
  booting: false,

  view: 'dial',            // dial | assign | stats | reps | script
  tab: 'new',              // new | fu
  queues: { new: [], fu: [] },
  idx: 0,
  loaded: false,
  loading: false,
  loadError: '',
  warning: '',
  syncedAt: null,

  todayCount: 0,
  /** The team's date as the server sees it (Mountain), so the phone's count rolls over with it. */
  today: localYmd(),
  /** Undo count, kept per day on this phone. The server count is the calls actually logged. */
  countAdjust: 0,
  canUndo: false,

  picked: null,
  form: { notes: '', followUp: '', followUpTime: '' },
  saving: false,
  msg: { text: '', err: false },

  /** The script in use: an admin's saved version, or the built-in one. */
  script: cloneScript(),
  scriptIsCustom: false,
  scriptPanel: 'script',   // script | obj

  toast: '',
});

// ---------------------------------------------------------------------------
// Startup and sign-in
// ---------------------------------------------------------------------------

/**
 * Undo count is kept on the phone as { date, n }, and only counts on the day it was made. Keyed by
 * the server's date, not the phone's: the server counts calls by Mountain time, and a dialer tab
 * left open overnight must not carry yesterday's -1 into today.
 */
const ADJUST_KEY = 'qt_sales_adjust_v2';

function loadAdjust() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(ADJUST_KEY)); } catch { /* corrupt or blocked */ }
  state.countAdjust = saved && saved.date === state.today ? Number(saved.n) || 0 : 0;
}
function saveAdjust() {
  try { localStorage.setItem(ADJUST_KEY, JSON.stringify({ date: state.today, n: state.countAdjust })); } catch { /* private mode */ }
}

/** Take the server's date, and drop an undo from another day. */
function setToday(day) {
  if (!day || day === state.today) return;
  state.today = day;
  state.canUndo = false;
  loadAdjust();
}

export function init() {
  state.configured = cloud.configured;
  state.signedIn = cloud.signedIn();
  loadAdjust();
  cloud.onSessionChange(() => {
    const was = state.signedIn;
    state.signedIn = cloud.signedIn();
    if (was && !state.signedIn) {
      loadSeq += 1;
      state.loading = false;
      state.me = null;
      state.loaded = false;
      state.queues = { new: [], fu: [] };
      clearAdjust();
    }
  });
}

/** After mount: who am I, then my leads. */
export async function boot() {
  if (!state.signedIn) return;
  state.booting = true;
  state.blocked = '';
  const r = await cloud.call('me');
  state.booting = false;
  if (!r.ok) {
    if (r.status === 403) state.blocked = r.data.error;
    else state.loadError = r.data.error;
    return;
  }
  state.me = r.data.rep;
  setToday(r.data.today);
  applyScript(r.data.script);
  state.todayCount = r.data.todayCount || 0;
  await loadQueue();
}

export function applyScript(saved) {
  state.scriptIsCustom = !!saved;
  state.script = cloneScript(saved || undefined);
}

export const requestCode = (email) => cloud.requestCode(email);

export async function verifyCode(email, code) {
  const r = await cloud.verifyCode(email, code);
  if (r.ok) { state.signedIn = true; boot(); }
  return r;
}

/** Everything about the last person, gone: a shared phone must not show the next rep their leads or count. */
export function signOut() {
  cloud.signOut();
  state.signedIn = false;
  state.me = null;
  state.blocked = '';
  state.loadError = '';
  state.view = 'dial';
  state.tab = 'new';
  state.idx = 0;
  state.loaded = false;
  state.queues = { new: [], fu: [] };
  state.todayCount = 0;
  state.canUndo = false;
  state.msg = { text: '', err: false };
  loadSeq += 1;
  state.loading = false;
  attempt = null;
  clearAdjust();
  savedAt.clear();
  resetForm();
}

/** The Undo count adjustment belongs to whoever made it: the next person on this phone starts at zero. */
function clearAdjust() {
  state.countAdjust = 0;
  try { localStorage.removeItem(ADJUST_KEY); } catch { /* private mode */ }
}

export const email = () => cloud.sessionEmail();

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

export const list = () => (state.tab === 'new' ? state.queues.new : state.queues.fu);
export const current = () => list()[state.idx] || null;
export const callsToday = () => Math.max(0, state.todayCount + state.countAdjust);
export const goal = () => (state.me && state.me.dailyGoal) || 20;

/**
 * Load both queues. `background` merges into what is on screen instead of replacing it, so a
 * refresh never moves the lead the rep is on the phone with; `force` asks the server to go to
 * Notion now rather than serve its cache.
 */
/**
 * Leads saved on this phone in the last ten minutes, by page id.
 *
 * A refresh that was already in flight when the rep tapped Save carries the lead as it was before
 * the save, and merging it would put the lead they just called back in the queue to be called
 * again. Anything saved here recently is dropped from every reply; by the time it ages out, the
 * server's copy has the save in it.
 */
const savedAt = new Map();
const SAVED_FOR_MS = 10 * 60_000;
const recentlySaved = (id) => {
  const at = savedAt.get(id);
  if (at && Date.now() - at < SAVED_FOR_MS) return true;
  savedAt.delete(id);
  return false;
};

/** Bumped on sign-out, so a queue reply that was in flight for the last person is thrown away. */
let loadSeq = 0;

export async function loadQueue({ force = false, background = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  if (!background) state.loadError = '';
  const seq = loadSeq;
  const r = await cloud.call('queue', { force });
  // A reply for whoever was signed in before: dropped, and it no longer holds the loading flag.
  if (seq !== loadSeq) return;
  state.loading = false;

  if (!r.ok) {
    if (r.status === 403) state.blocked = r.data.error;
    // A failed background refresh changes nothing on screen: the list the rep has still works.
    else if (!background || !state.loaded) state.loadError = r.data.error;
    return;
  }

  setToday(r.data.today);
  const keep = (l) => !recentlySaved(l.pageId);
  const fresh = { new: (r.data.new || []).filter(keep), fu: (r.data.followUps || []).filter(keep) };
  if (background && state.loaded) {
    for (const key of ['new', 'fu']) {
      if (key === state.tab) {
        const m = mergeQueue(state.queues[key], state.idx, fresh[key]);
        state.queues[key] = m.list;
        state.idx = m.idx;
      } else {
        state.queues[key] = fresh[key];
      }
    }
  } else {
    state.queues = fresh;
    state.idx = 0;
    resetForm();
  }
  state.loaded = true;
  state.loadError = '';
  state.warning = r.data.warning || '';
  state.syncedAt = r.data.syncedAt;
  if (typeof r.data.todayCount === 'number') state.todayCount = r.data.todayCount;
}

let refreshTimer = null;

/**
 * Pick up new leads and follow-ups every five minutes while the dialer is open and visible.
 * The server only goes to Notion when its copy is older than four minutes, so this costs at most
 * one Notion refresh per rep per cycle, however many phones are open.
 */
export function startRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (document.hidden || !state.signedIn || !state.me || state.saving || state.view !== 'dial') return;
    loadQueue({ background: true });
  }, 5 * 60_000);
}

export function resetForm() {
  state.picked = null;
  state.form = { notes: '', followUp: '', followUpTime: '' };
  state.scriptPanel = 'script';
}

export function setTab(tab) {
  if (state.saving) return;
  state.tab = tab;
  state.idx = 0;
  state.msg = { text: '', err: false };
  resetForm();
}

/** Tapping an outcome only selects it; tapping it again clears it. */
export function pick(key) {
  if (state.saving) return;
  state.picked = state.picked === key ? null : key;
}

export function skip() {
  if (state.saving) return;
  state.idx += 1;
  state.msg = { text: '', err: false };
  resetForm();
}

export function undoCount() {
  if (!state.canUndo) return;
  state.countAdjust -= 1;
  state.canUndo = false;
  saveAdjust();
}

/**
 * Save & next.
 *
 * On success the lead leaves this queue (it is called; any follow-up it now has is not due today)
 * and the next one is on screen with a clean form. On failure nothing moves: same lead, same
 * notes, same outcome picked, and the reason on screen.
 */
export async function save() {
  const lead = current();
  if (!lead || !state.picked || state.saving) return;
  state.saving = true;
  state.msg = { text: 'Saving…', err: false };

  // One id per try at saving this lead, kept through retries: if a try reached Notion and only
  // its answer was lost, the server recognises the retry and says so instead of saving twice.
  if (!attempt || attempt.pageId !== lead.pageId) attempt = { pageId: lead.pageId, id: newAttemptId() };

  const r = await cloud.call('save', {
    attemptId: attempt.id,
    pageId: lead.pageId,
    outcome: state.picked,
    notes: state.form.notes,
    followUp: state.form.followUp || null,
    followUpTime: state.form.followUp ? (state.form.followUpTime || null) : null,
  });
  state.saving = false;

  // Already saved a moment ago: the earlier tap (or the one whose answer the signal dropped)
  // went through. Saving again would double the note, so move on as if this one had.
  if (r.status === 409) {
    attempt = null;
    removeSaved(lead);
    resetForm();
    state.msg = { text: `${lead.business || 'That lead'} was already saved. On to the next one.`, err: false, where: 'top' };
    return 'saved';
  }

  if (!r.ok) {
    let text = r.data.error;
    // No answer at all: the request may have reached Notion before the signal dropped.
    if (r.status === 0) text += ' It may have saved. Tap Save & next again: if it did, the dialer will say so and move on.';
    if (r.status === 403 && /turned off|isn't set up/.test(text)) state.blocked = text;
    if (r.status === 403 && /reassigned/.test(text)) {
      // It is not theirs any more; take it off the screen rather than leave a lead they cannot save.
      list().splice(state.idx, 1);
      resetForm();
    }
    state.msg = { text, err: true };
    return 'failed';
  }

  attempt = null;
  removeSaved(lead);
  if (typeof r.data.todayCount === 'number') state.todayCount = r.data.todayCount;
  else state.todayCount += 1;
  state.canUndo = true;
  resetForm();
  const m = savedMessage(r.data);
  if (callsToday() === goal()) m.text += ` That's ${goal()}! Goal hit.`;
  // At the top, where the next lead starts, even when the calendar or the alert failed:
  // the call itself saved, and the rep is looking at the top of the next card.
  state.msg = { ...m, where: 'top' };
  return 'saved';
}

let attempt = null;
function newAttemptId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Take a saved lead out of both queues, and remember it so no in-flight refresh brings it back. */
function removeSaved(lead) {
  savedAt.set(lead.pageId, Date.now());
  const at = list().findIndex((l) => l.pageId === lead.pageId);
  if (at >= 0) list().splice(at, 1);
  const other = state.tab === 'new' ? state.queues.fu : state.queues.new;
  const o = other.findIndex((l) => l.pageId === lead.pageId);
  if (o >= 0) other.splice(o, 1);
}

/** Back to the first lead of this queue, so skipped leads can be called after all. */
export function backToStart() {
  state.idx = 0;
  state.msg = { text: '', err: false };
  resetForm();
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export const isAdmin = () => !!(state.me && state.me.role === 'admin');

export function setView(view) {
  if (state.saving) return;
  if (view !== 'dial' && !isAdmin()) return;
  state.view = view;
}

/** One admin request, as `{ ok, data, error }`. The screens own their own loading state. */
export async function admin(action, payload) {
  const r = await cloud.call(action, payload);
  if (r.status === 403 && /turned off|isn't set up/.test(r.data.error || '')) state.blocked = r.data.error;
  return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.data.error };
}

export async function saveScript(script) {
  const r = await admin('script-save', { script });
  if (r.ok) applyScript(r.data.script);
  return r;
}

let toastTimer = null;
export function toast(text) {
  state.toast = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ''; }, 3500);
}
