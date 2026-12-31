/**
 * Sign-in, and the one Edge Function the dialer talks to.
 *
 * The auth half is ported from app/js/cloud.js -- the same Supabase project and the same
 * code-by-email sign-in, already proven on the invoice app -- with its own session key. Sharing
 * the invoice app's key would sign a rep into /app on the same phone, which shows them nothing
 * (RLS shuts reps out) but is still a door that has no reason to be open.
 *
 * Nothing here talks to Notion or Google. The browser never holds those credentials; every lead
 * read and write goes through `sales-dialer`, which checks who is asking first.
 */

const CFG = window.QT_CONFIG || {};
const BASE = String(CFG.supabaseUrl || '').replace(/\/$/, '');
const ANON = CFG.supabaseAnonKey || '';

export const configured = !!(BASE && ANON);

const SESSION_KEY = 'qt_sales_session_v1';

let session = null;
try { session = JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { /* corrupt or blocked */ }

const watchers = new Set();
export const onSessionChange = (fn) => { watchers.add(fn); return () => watchers.delete(fn); };

function setSession(next) {
  session = next;
  try {
    if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* private browsing -- the session just won't survive a reload */ }
  watchers.forEach((fn) => fn(session));
}

export const signedIn = () => configured && !!session;
export const sessionEmail = () => (session && session.email) || '';

function authFetch(path, opts = {}) {
  return fetch(BASE + path, {
    ...opts,
    headers: { apikey: ANON, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
}

const fromToken = (d, email) => ({
  access_token: d.access_token,
  refresh_token: d.refresh_token,
  expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
  email: (d.user && d.user.email) || email || '',
});

/** A usable access token, refreshed first when it is within a minute of expiring. */
export async function validToken() {
  if (!session) return null;
  if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;

  const r = await authFetch('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST', body: JSON.stringify({ refresh_token: session.refresh_token }),
  });
  // A disabled rep's login is banned, so this is where they get signed out for good.
  if (!r.ok) { setSession(null); return null; }
  setSession(fromToken(await r.json(), session.email));
  return session.access_token;
}

/**
 * Email a sign-in code. A code rather than a magic link for the reason the invoice app found:
 * on a phone, a link opens in the mail app's own browser and the session lands there, not here.
 * `create_user: false` -- only people an admin has added can get a code at all.
 */
export async function requestCode(email) {
  const r = await authFetch('/auth/v1/otp', {
    method: 'POST', body: JSON.stringify({ email, create_user: false }),
  });
  if (r.ok) return { ok: true };
  const detail = await r.json().catch(() => ({}));
  const raw = detail.msg || detail.error_description || '';
  if (/signups? not allowed/i.test(raw)) {
    return { ok: false, error: 'That email isn\'t set up for the dialer. Ask Danny to add you.' };
  }
  if (/rate limit|too many/i.test(raw)) {
    return { ok: false, error: 'Too many codes requested. Wait a minute and try again.' };
  }
  if (/banned/i.test(raw)) {
    return { ok: false, error: 'Your dialer access is turned off. Talk to Danny.' };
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
    const error = /expired|invalid/i.test(detail)
      ? 'That code didn\'t work. Only the newest code is valid, and codes expire after an hour. Tap Resend code for a fresh one.'
      : detail || 'That code didn\'t work. Check it or send a new one.';
    return { ok: false, error };
  }
  setSession(fromToken(d, email));
  return { ok: true };
}

export function signOut() { setSession(null); }

/**
 * How long to wait on the function. Assigning fifty leads is fifty Notion updates, two at a time,
 * so it is the slow one; everything else answers in a second or two.
 */
const TIMEOUT_MS = 90_000;

/**
 * Call sales-dialer. Always resolves: `{ ok, status, data }`, with `data.error` the sentence to
 * show on failure. A network failure is status 0, which the save path treats as "may have saved".
 */
export async function call(action, payload = {}) {
  const token = await validToken();
  if (!token) return { ok: false, status: 401, data: { error: 'Please sign in again.' } };

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(BASE + '/functions/v1/sales-dialer', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: ANON, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
      signal: stop.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) setSession(null);
    return { ok: r.ok, status: r.status, data: r.ok ? data : { error: data.error || `The server said ${r.status}.` } };
  } catch (err) {
    const error = err && err.name === 'AbortError'
      ? 'That took too long and was stopped.'
      : 'Couldn\'t reach QuickTurn. Check your signal.';
    return { ok: false, status: 0, data: { error } };
  } finally {
    clearTimeout(timer);
  }
}
