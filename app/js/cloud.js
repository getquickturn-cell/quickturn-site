/**
 * Supabase auth, REST and the draft/send Edge Function calls.
 *
 * This is a faithful port of the working code from the old single-page app, reorganised but not
 * redesigned. The session refresh and the two-way merge in `pull()` are subtle and already proven
 * against the live database — reworking them days before the pilot is where bugs would come from.
 *
 * Everything here is plain async functions over `fetch`. No reactive state: the store owns that.
 */

import { blankProfile, num } from './core.js';

const CFG = window.QT_CONFIG || {};
const BASE = String(CFG.supabaseUrl || '').replace(/\/$/, '');
const ANON = CFG.supabaseAnonKey || '';

/** Whether a Supabase project is configured at all. Without it the app is local-only. */
export const configured = !!(BASE && ANON);

const SESSION_KEY = 'qt_session_v1';

let session = null;
try { session = JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { /* corrupt or blocked */ }

/** Listeners notified whenever the signed-in session changes, so the UI can re-render. */
const watchers = new Set();
export const onSessionChange = (fn) => { watchers.add(fn); return () => watchers.delete(fn); };

function setSession(next) {
  session = next;
  try {
    if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* private browsing — the session just won't survive a reload */ }
  watchers.forEach((fn) => fn(session));
}

export const currentSession = () => session;
export const signedIn = () => configured && !!session;

/**
 * A sign-in redirect lands back here with its result in the URL hash — tokens on success, a reason
 * on failure. Read it once, then strip the hash so tokens are not left in the address bar.
 *
 * Failures used to be dropped on the floor, which is how "token is invalid or expired" turned into
 * a sign-in screen that just sat there. The usual cause is not the user: Gmail and Outlook prefetch
 * links in email to scan them, consuming a single-use token before anyone clicks it. That is why
 * this app signs in with a 6-digit code — but the hash still has to be read, because an old link in
 * someone's inbox will keep landing here.
 */
export let redirectError = '';

if (location.hash.length > 1) {
  const hash = new URLSearchParams(location.hash.slice(1));

  if (hash.get('access_token')) {
    setSession({
      access_token: hash.get('access_token'),
      refresh_token: hash.get('refresh_token'),
      expires_at: Math.floor(Date.now() / 1000) + (parseInt(hash.get('expires_in'), 10) || 3600),
      email: '',
    });
    history.replaceState(null, '', location.pathname + location.search);
  } else if (hash.get('error') || hash.get('error_description')) {
    const detail = (hash.get('error_description') || hash.get('error') || '').replace(/\+/g, ' ');
    redirectError = /expired|invalid/i.test(detail)
      ? `That sign-in link didn't work (${detail}). Links get used up by email providers scanning them — request a code below instead.`
      : `Sign-in failed: ${detail}`;
    history.replaceState(null, '', location.pathname + location.search);
  }
}

function authFetch(path, opts = {}) {
  return fetch(BASE + path, {
    ...opts,
    headers: { apikey: ANON, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
}

/** A usable access token, refreshing it first if it is within a minute of expiry. */
export async function validToken() {
  if (!session) return null;
  if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;

  const r = await authFetch('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST', body: JSON.stringify({ refresh_token: session.refresh_token }),
  });
  if (!r.ok) { setSession(null); return null; }

  const d = await r.json();
  setSession({
    access_token: d.access_token,
    refresh_token: d.refresh_token,
    expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
    email: (d.user && d.user.email) || session.email,
  });
  return session.access_token;
}

/**
 * Send a 6-digit code. Supabase sends a code rather than a link when `redirect_to` is omitted,
 * which is what the pilot wants: a mechanic reads six digits off a text far more easily than
 * they open a link in the right browser.
 */
export async function requestCode(email) {
  const r = await authFetch('/auth/v1/otp', {
    method: 'POST', body: JSON.stringify({ email, create_user: false }),
  });
  if (r.ok) return { ok: true };

  const detail = await r.json().catch(() => ({}));
  const raw = detail.msg || detail.error_description || '';

  // "Signups not allowed for otp" is GoTrue saying the address has no account, because the
  // project has sign-ups disabled. Read literally it sounds like a broken feature; what it
  // actually means is that somebody has to add the user in Supabase first.
  if (/signups? not allowed/i.test(raw)) {
    return {
      ok: false,
      error: 'That email has no QuickTurn account yet. Someone needs to add it in Supabase '
        + '(Authentication → Users → Add user, with Auto Confirm ticked).',
    };
  }
  if (/rate limit|too many/i.test(raw)) {
    return { ok: false, error: 'Too many codes requested. Wait a minute and try again.' };
  }

  return { ok: false, error: raw || 'Could not send a code to that address.' };
}

export async function verifyCode(email, code) {
  const r = await authFetch('/auth/v1/verify', {
    method: 'POST', body: JSON.stringify({ type: 'email', email, token: String(code).trim() }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    const detail = d.msg || d.error_description || '';
    // GoTrue says "Token has expired or is invalid" for three different situations, and the raw
    // wording sends people looking for a problem with the code they just typed. Name the real
    // causes instead: only the newest code works, and codes expire in an hour.
    const error = /expired|invalid/i.test(detail)
      ? 'That code didn\'t work. Only the most recent code is valid, and codes expire after an hour — use Resend code to get a fresh one.'
      : detail || 'That code didn\'t work. Check it or send a new one.';
    return { ok: false, error };
  }
  setSession({
    access_token: d.access_token,
    refresh_token: d.refresh_token,
    expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
    email: (d.user && d.user.email) || email,
  });
  return { ok: true };
}

export function signOut() { setSession(null); }

/** Fill in the signed-in email, which a magic-link session does not carry. */
export async function loadEmail() {
  const token = await validToken();
  if (!token) return;
  const r = await authFetch('/auth/v1/user', { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return;
  const user = await r.json();
  setSession({ ...session, email: user.email || '' });
}

// ---------------------------------------------------------------------------
// PostgREST
// ---------------------------------------------------------------------------

async function rest(path, opts = {}) {
  const token = await validToken();
  if (!token) throw new Error('signed out');
  const r = await fetch(BASE + '/rest/v1/' + path, {
    ...opts,
    headers: {
      apikey: ANON, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) throw new Error('cloud ' + r.status + ' ' + (await r.text()).slice(0, 160));
  return r.status === 204 ? null : r.json().catch(() => null);
}

/**
 * The sms_phone columns are how `sms-inbound` matches an incoming text to a mechanic, by exact
 * E.164 match on any of them. The texting numbers win over the business line, because the number
 * a mechanic texts from is usually their personal cell, not what the invoice prints.
 */
const mechRow = (p) => {
  // Every number this mechanic may text from, in the three columns sms-inbound matches on.
  // The business line is included only as a fallback when no texting number is given, since
  // plenty of mechanics text from the same phone the invoice prints.
  const numbers = [p.textFrom, p.textFrom2, p.textFrom3]
    .map(normPhoneOrNull).filter(Boolean);
  if (!numbers.length) {
    const fallback = normPhoneOrNull(p.phone);
    if (fallback) numbers.push(fallback);
  }
  const unique = [...new Set(numbers)];

  return {
    id: p.id,
    data: p,
    sms_phone: unique[0] ?? null,
    sms_phone2: unique[1] ?? null,
    sms_phone3: unique[2] ?? null,
    updated_at: new Date().toISOString(),
  };
};

/** Null rather than "+" for a blank field, so an empty profile cannot claim every unmatched text. */
function normPhoneOrNull(v) {
  const digits = String(v || '').replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return digits ? '+' + digits : null;
}

const invRow = (i) => ({
  id: i.id,
  mechanic_id: i.profileId,
  number: num(i.number),
  status: i.status || 'Draft',
  total: Math.round(num(i.total) * 100) / 100,
  data: i.job,
  updated_at: new Date().toISOString(),
});

const upsert = (table, rows) => rest(table, {
  method: 'POST',
  headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
  body: JSON.stringify(rows),
});

export const saveMechanic = (p) => upsert('mechanics', [mechRow(p)]);

export async function saveInvoice(inv, profile) {
  if (profile) await upsert('mechanics', [mechRow(profile)]);
  await upsert('invoices', [invRow(inv)]);
}

export const saveAll = async (profiles, invoices) => {
  if (profiles.length) await upsert('mechanics', profiles.map(mechRow));
  if (invoices.length) await upsert('invoices', invoices.map(invRow));
};

/**
 * Record what the AI drafted against what was sent.
 *
 * Insert-only and never read back by the app: this is measurement, not state, and nothing on
 * screen depends on it. It is also deliberately not allowed to break a send -- an invoice going
 * out matters more than the row describing it, so the caller swallows the failure.
 */
/**
 * Ask Postgres for an invoice number no other browser can also be using.
 *
 * Returns null rather than throwing on any failure. A number worked out in this browser is what
 * happened before this existed, so falling back to it is the behaviour we already shipped and
 * tested -- where failing the send outright would be a new way to not get an invoice out, which
 * is the one outcome the pilot cannot afford.
 *
 * `invoiceId` must be this invoice's own id. Without it the invoice's existing row reads as
 * somebody else holding the number, and every send would renumber itself.
 */
export async function reserveInvoiceNumber(mechanicId, invoiceId, keep) {
  try {
    const rows = await rest('rpc/next_invoice_number', {
      method: 'POST',
      body: JSON.stringify({ mech: mechanicId, inv_id: invoiceId ?? null, keep: keep ?? null }),
    });
    const n = Number(Array.isArray(rows) ? rows[0] : rows);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (err) {
    console.error('Could not reserve an invoice number', err);
    return null;
  }
}

export const saveDraftReview = (row) => rest('draft_reviews', {
  method: 'POST',
  headers: { Prefer: 'return=minimal' },
  body: JSON.stringify([row]),
});

/**
 * The team's own settings, in a single row keyed `app`.
 *
 * One row rather than a column on `mechanics`, because these are decisions about how QuickTurn
 * is staffed and not about any one mechanic. `sms-inbound` reads the same row with the service
 * role when a text lands, so what Settings shows and what actually gets texted cannot drift.
 *
 * Returns null when the row is missing, which is a different thing from settings that are off:
 * the caller leaves the controls disabled rather than showing a toggle that reads "off" and
 * would write that reading back over whatever is really stored.
 */
export async function loadSettings() {
  const rows = await rest('app_settings?select=data&id=eq.app&limit=1');
  const row = Array.isArray(rows) ? rows[0] : null;
  return row ? (row.data || {}) : null;
}

export const saveSettings = (data) => upsert('app_settings', [{
  id: 'app', data, updated_at: new Date().toISOString(),
}]);

export const remove = (table, id) =>
  rest(`${table}?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });

/**
 * Two-way merge between this browser and the cloud.
 *
 * Ported verbatim in behaviour from the old app. The rules that matter:
 *  - An empty cloud plus real local data means this browser is the source of truth: upload it.
 *  - Otherwise the cloud wins for rows it has, and local-only rows are pushed up rather than lost.
 *  - A profile still called "New mechanic" with no invoices is not real data and is not uploaded.
 */
export async function pull(state) {
  const [mechs, invs] = await Promise.all([
    rest('mechanics?select=id,data'),
    rest('invoices?select=id,mechanic_id,number,status,total,data,created_at&order=number.desc'),
  ]);

  const realLocal = state.invoices.length
    || state.profiles.some((p) => p.businessName && p.businessName !== 'New mechanic');

  if (!mechs.length && realLocal) {
    await saveAll(state.profiles, state.invoices);
    return { uploaded: true };
  }
  if (!mechs.length) return { uploaded: false };

  const cloudMechIds = new Set(mechs.map((m) => m.id));
  const cloudInvIds = new Set(invs.map((i) => i.id));

  const localOnlyProfiles = state.profiles.filter((p) => !cloudMechIds.has(p.id)
    && (p.businessName !== 'New mechanic' || state.invoices.some((i) => i.profileId === p.id)));
  const localOnlyInvoices = state.invoices.filter((i) => !cloudInvIds.has(i.id)
    && (cloudMechIds.has(i.profileId) || localOnlyProfiles.some((p) => p.id === i.profileId)));

  if (localOnlyProfiles.length) await upsert('mechanics', localOnlyProfiles.map(mechRow));
  if (localOnlyInvoices.length) await upsert('invoices', localOnlyInvoices.map(invRow));

  return {
    uploaded: false,
    profiles: mechs
      .map((m) => ({ ...blankProfile(m.id), ...m.data, id: m.id }))
      .concat(localOnlyProfiles),
    invoices: invs
      .map((i) => ({
        id: i.id, profileId: i.mechanic_id, number: i.number, status: i.status,
        total: num(i.total), job: i.data, savedAt: i.created_at,
      }))
      .concat(localOnlyInvoices),
  };
}

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

/**
 * Every message, not just the unactioned ones.
 *
 * The queue used to fetch `status=eq.new` alone, so a message became invisible the moment it was
 * drafted or dismissed — "not a job" was unrecoverable. All three states come down together now
 * and the view splits them: waiting, attached to an invoice, archived.
 *
 * One request with a generous limit rather than three: at pilot volume — five mechanics, a
 * handful of jobs a day — the whole table is smaller than a single page of results.
 */
const INBOX_COLS = 'id,received_at,from_phone,mechanic_id,body,media,status,invoice_id,transcript';

/**
 * The queue.
 *
 * `auto_note` is asked for separately from the rest, and that is about deploy order rather than
 * taste. A PostgREST `select` is all or nothing: naming a column the database does not have yet
 * fails the whole request with `42703`, and pushing to main ships this file the moment it lands
 * while supabase/schema.sql has to be run by hand. Named inline, a push that got ahead of the SQL
 * by five minutes would empty the queue for the whole team -- the one screen the pilot runs on.
 *
 * So: ask for it, and if the column is not there yet, ask again without it. One wasted round trip
 * on an out-of-date database, and a queue that keeps working either way.
 */
export async function loadInbox() {
  const tail = '&order=received_at.desc&limit=400';
  try {
    return await rest(`inbound_messages?select=${INBOX_COLS},auto_note,asked_at${tail}`);
  } catch (err) {
    if (!/42703|auto_note|asked_at/.test(String(err))) throw err;
    console.warn('No auto_note column yet -- run supabase/schema.sql. Loading the queue without it.');
    return await rest(`inbound_messages?select=${INBOX_COLS}${tail}`);
  }
}

/**
 * Every text QuickTurn has sent one mechanic.
 *
 * The inbound half of the thread needs no query: `loadInbox` already pulls every status, so the
 * mechanic's own texts are in the queue the screen is holding. Only our side is missing.
 *
 * Returns [] rather than throwing when the table is not there yet, for the same reason
 * `loadInbox` retries without `auto_note`: pushing to main ships this file immediately while
 * supabase/schema.sql is run by hand, and a review screen that breaks because the history is
 * missing is far worse than one that shows no history.
 */
export async function loadOutbound(mechanicId, phones = []) {
  if (!mechanicId) return [];

  // Matched on the phone as well as the id, because a row can carry no id at all. One already
  // does: an ask sent from a browser holding an older copy of the app recorded `mechanic_id`
  // null, and an id-only filter hides such a row for good -- so the history skipped a question
  // we really did send, which is the one thing this panel exists to prevent.
  const clean = [...new Set(phones.filter((p) => /^\+1\d{10}$/.test(p)))];
  const or = [`mechanic_id.eq.${mechanicId}`]
    .concat(clean.length ? [`to_phone.in.(${clean.join(',')})`] : []);
  const q = 'outbound_messages?select=id,sent_at,to_phone,mechanic_id,body,kind,invoice_id'
    + `&or=(${encodeURIComponent(or.join(','))})&order=sent_at.desc&limit=60`;
  try {
    return await rest(q);
  } catch (err) {
    if (!/42P01|404|outbound_messages/.test(String(err))) throw err;
    console.warn('No outbound_messages table yet -- run supabase/schema.sql. Showing their texts only.');
    return [];
  }
}

const setMessages = (ids, patch) => rest(`inbound_messages?id=in.(${ids.join(',')})`, {
  method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch),
});

export const ignoreMessages = (ids) => setMessages(ids, { status: 'ignored' });
export const useMessages = (ids, invoiceId) => setMessages(ids, { status: 'used', invoice_id: invoiceId });

/**
 * Attach texts to a mechanic after the fact.
 *
 * `sms-inbound` resolves the sender when the text arrives, so a number added to a profile later
 * leaves every earlier text from it orphaned. This corrects the rows rather than papering over
 * them in the view, so the inbound function and the app agree from then on.
 */
export const setMessageMechanic = (ids, mechanicId) => setMessages(ids, { mechanic_id: mechanicId });

/** Back to the queue. Clears any invoice link, since an archived message never had a real one. */
export const unarchiveMessages = (ids) => setMessages(ids, { status: 'new', invoice_id: null });

// ---------------------------------------------------------------------------
// Edge Functions
// ---------------------------------------------------------------------------

/**
 * How long to wait before giving up on the function.
 *
 * Drafting is the slow one: it downloads photos from Twilio, transcribes voice memos, and gives
 * Claude room to think, with up to three attempts. Three minutes is generous for that and still
 * finite — which matters now that the whole screen is blocked while it runs. Without a limit a
 * stalled request would lock the app until someone reloaded.
 */
const CALL_TIMEOUT_MS = 180_000;

async function callFunction(payload) {
  const token = await validToken();
  if (!token) throw new Error('signed out');

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), CALL_TIMEOUT_MS);
  try {
    const r = await fetch(BASE + '/functions/v1/draft-invoice', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: ANON, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: stop.signal,
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, data };
  } catch (err) {
    if (err.name === 'AbortError') {
      return { ok: false, data: { error: 'That took too long and was stopped. Try again, or with fewer photos.' } };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Ask Claude for structured invoice data from notes, photos and/or texts already in the Inbox. */
export async function draft({ notes, images, messageIds }) {
  const { ok, data } = await callFunction({
    notes: notes || '',
    images: (images || []).map(({ media_type, data: bytes }) => ({ media_type, data: bytes })),
    messageIds: messageIds || [],
  });
  if (!ok || !data.draft) {
    // `heard` comes back on failure too: a memo that transcribed to nothing is the likeliest
    // reason a draft failed, and that is worth showing rather than guessing at.
    return { ok: false, error: data.error || 'Drafting failed. Try again.', heard: data.heard || [] };
  }
  return { ok: true, draft: data.draft, heard: data.heard || [] };
}

/**
 * A message's attachments -- photos and voice memos -- as data the browser can render.
 *
 * Fetched on demand rather than with the queue: these are full-size phone photos and recordings,
 * and pulling every one for every waiting job would make opening the queue slow for the sake of
 * attachments nobody has asked to see.
 */
export async function loadMedia(messageId) {
  const { ok, data } = await callFunction({ action: 'media', messageId });
  if (!ok) return { ok: false, error: data.error || 'Could not load the attachments.' };
  return { ok: true, images: data.images || [], audio: data.audio || [] };
}

/**
 * Email the mechanic their QuickBooks CSV, with a PDF of the invoice alongside it.
 *
 * A phone often cannot open a CSV sent as an MMS, and A2P forbids links, so there is nowhere to
 * point them either. The image goes by text because that is what gets forwarded to a customer;
 * the CSV goes to an inbox because that is where it gets used.
 */
export async function emailInvoice(payload) {
  const { ok, data } = await callFunction({ action: 'email', ...payload });
  if (!ok) return { ok: false, error: data.error || 'Could not send the email.' };
  return { ok: true, pdfFailed: !!data.pdfFailed };
}

/**
 * Text a mechanic the list of what their job is still missing.
 *
 * Both the job and the text go over. The text is what gets sent -- the box on the review screen
 * is editable, and an admin can replace the generated ask entirely or type something unrelated.
 * The job still goes so the function can generate the message when no text is supplied, which
 * keeps the automation and the button asking in the same words by default.
 *
 * The function refuses anything that reads as a link, whoever typed it: A2P registration does
 * not allow them.
 */
/**
 * Transcribe voice memos sitting in the queue, so the words are there before anyone drafts.
 *
 * Returns [] on any failure rather than throwing. This runs off the queue refresh, and a queue
 * that breaks because a transcript could not be fetched would be far worse than one showing a
 * memo with no words yet -- which is exactly what it showed before this existed.
 */
export async function transcribeWaiting(messageIds) {
  if (!messageIds.length) return [];
  try {
    const { ok, data } = await callFunction({ action: 'transcribe', messageIds });
    return ok && Array.isArray(data.transcribed) ? data.transcribed : [];
  } catch (err) {
    console.warn('Could not transcribe waiting memos', err);
    return [];
  }
}

export async function askMechanicForMissing({ to, job, messageIds, text, mechanicId }) {
  const { ok, data } = await callFunction({ action: 'ask-missing', to, job, messageIds, text, mechanicId });
  return ok
    ? { ok: true, text: data.text || '', asked: data.asked || [] }
    : { ok: false, error: data.error || 'Could not send the text.' };
}

/**
 * Text the finished invoice image to the mechanic.
 *
 * The function uploads the PNG to the private `invoices` bucket and sends it as an MMS attachment.
 * A2P registration forbids links, which is why the image goes as an attachment and the CSV goes
 * by email instead.
 */
export async function sendInvoiceImage({ to, png, text, invoiceId, mechanicId }) {
  const { ok, data } = await callFunction({ action: 'send', to, png, text, invoiceId, mechanicId });
  return ok ? { ok: true } : { ok: false, error: data.error || 'Could not send the text.' };
}

// ---------------------------------------------------------------------------
// QuickBooks Online (supabase/functions/quickbooks)
// ---------------------------------------------------------------------------
//
// The mechanic's QuickBooks tokens never come to the browser. Everything here asks the function,
// which keeps them server-side, and every call carries the team login like the others do.

async function callQuickBooks(payload) {
  const token = await validToken();
  if (!token) return { ok: false, status: 0, data: { error: 'Sign in first.' } };
  try {
    const r = await fetch(BASE + '/functions/v1/quickbooks', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: ANON, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } catch (err) {
    console.warn('QuickBooks call failed', err);
    return { ok: false, status: 0, data: { error: 'Could not reach QuickBooks. Check your connection and try again.' } };
  }
}

/** Which mechanics have connected QuickBooks, and whether the test (sandbox) or live keys are in use. */
export const qbStatus = () => callQuickBooks({ action: 'status' });
/** A one-time link (valid 7 days) that takes the mechanic to Intuit's sign-in to connect. */
export const qbLink = (mechanicId) => callQuickBooks({ action: 'link', mechanicId });
/** Revoke QuickTurn's access at Intuit and forget the connection. */
export const qbDisconnect = (mechanicId) => callQuickBooks({ action: 'disconnect', mechanicId });
/** Create the invoice in the mechanic's QuickBooks, or update it if it is already there. */
export const qbSendInvoice = (invoiceId) => callQuickBooks({ action: 'invoice', invoiceId });

/** Pull this mechanic's customer list from QuickBooks into QuickTurn (replaces the old copy). */
export const qbRefreshCustomers = (mechanicId) => callQuickBooks({ action: 'customers', mechanicId });

/** The copy of a mechanic's QuickBooks customers, for matching names on drafts. [] on failure. */
export async function qbCustomerList(mechanicId) {
  try {
    const rows = await rest(`qbo_customers?mechanic_id=eq.${encodeURIComponent(mechanicId)}`
      + '&select=qbo_id,display_name,company_name,email,phone,bill_address&order=display_name&limit=10000');
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn('Could not read the QuickBooks customer list', err);
    return [];
  }
}

/** The highest plain invoice number already in this mechanic's QuickBooks (read-only). */
export const qbNumbers = (mechanicId) => callQuickBooks({ action: 'numbers', mechanicId });

/** Whether this invoice is already in QuickBooks, and as what. Null when not, or on any failure. */
export async function qbSyncFor(invoiceId) {
  try {
    const rows = await rest(`qbo_invoice_sync?invoice_id=eq.${encodeURIComponent(invoiceId)}`
      + '&select=invoice_id,qbo_doc,qbo_total,our_total,synced_at');
    return (rows && rows[0]) || null;
  } catch (err) {
    console.warn('Could not read the QuickBooks sync record', err);
    return null;
  }
}
