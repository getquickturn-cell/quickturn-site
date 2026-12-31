// QuickTurn: sales-dialer (Supabase Edge Function)
// The server behind the rep dialer at getquickturn.com/sell.
//
// It holds the Notion and Google credentials so no browser ever sees them, and it is the only
// thing that touches the Call Tracker or the sales_* tables. Every request is checked here:
// a signed-in user with an active row in `sales_reps`, and for a rep, only leads whose
// Assigned To is that rep's name -- checked against Notion itself at save time, not just the cache.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   NOTION_TOKEN                 the internal integration's secret ("ntn_..."). Share ONLY the
//                                Call Tracker with that integration.
//   NOTION_CALL_TRACKER_ID       optional; the Call Tracker's data source id. Defaults to the
//                                one in the spec (41744e33-caf6-8119-9d46-000ba1b3efb2)
//   GOOGLE_SERVICE_ACCOUNT_JSON  the service account's JSON key, pasted whole. Share the
//                                getquickturn@gmail.com calendar with the service account's
//                                email, with "Make changes to events"
//   GOOGLE_CALENDAR_ID           optional; defaults to getquickturn@gmail.com
//   SALES_ALERT_PHONES           optional; comma-separated +1 numbers texted on Interested /
//                                Setting up (Danny). Uses the TWILIO_* secrets already set
//   SALES_ALERT_EMAILS           optional; comma-separated emails sent the same alert. Uses
//                                RESEND_API_KEY and SALES_FROM_EMAIL (or INVOICE_FROM_EMAIL)
//   Set at least one of the two alert secrets, or Danny is never told.
//
// Deploy with --no-verify-jwt (see supabase/deploy.sh): the function checks the caller itself and
// has to answer the CORS preflight, which platform JWT checking would reject.
//
// Jobs, all POST {action, ...}:
//   rep:   me, queue, save
//   admin: options, assign-preview, assign, stats, conversion, reps, rep-add, rep-update, script-save

import {
  alertText, calendarEvent, COMMISSION_PER_MECHANIC, FOLLOW_UP_STATUSES, NOT_CALLED, OUTCOMES,
  planSave, queues, addDays,
} from "../_shared/sales-rules.js";
import {
  assignPatch, choiceFilter, FIELDS, leadFromPage, optionsOf, savePatch, typesOf,
} from "../_shared/sales-notion.js";

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

/** Find a secret even if it was saved with spaces, different capitals, or a small typo. */
function secret(...names: string[]): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const env = Deno.env.toObject();
  for (const n of names) if (env[n]?.trim()) return env[n].trim();
  const wanted = names.map(norm);
  for (const [k, v] of Object.entries(env)) if (v?.trim() && wanted.includes(norm(k))) return v.trim();
  return "";
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

/** Thrown to end a request with a status and a sentence a rep can act on. */
class Refusal extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

/** The team's day. A call at 7pm Mountain is that day's call, not tomorrow's in UTC. */
const TZ = "America/Denver";
function today(at: Date | number = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((x) => x.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** PostgREST with the service role. Throws on anything but success. */
async function db(path: string, opts: RequestInit = {}): Promise<any> {
  const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`db ${r.status} ${(await r.text()).slice(0, 300)}`);
  if (r.status === 204) return null;
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

const rpc = (name: string, args: Record<string, unknown>) =>
  db(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });

const eq = (v: string) => `eq.${encodeURIComponent(v)}`;

// ---------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------

type Rep = { user_id: string; email: string; name: string; role: "admin" | "rep"; active: boolean; daily_goal: number };

/**
 * The signed-in rep, or a refusal.
 *
 * The active flag is read on every request, and that is what makes disabling a rep immediate.
 * Banning their login (rep-update does that too) only stops the next token refresh; an access
 * token already issued would keep working for up to an hour without this check.
 */
async function caller(req: Request): Promise<Rep> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!/^Bearer\s+\S+/.test(auth)) throw new Refusal(401, "Please sign in again.");
  const who = await fetch(`${SUPA_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: ANON } });
  if (!who.ok) throw new Refusal(401, "Please sign in again.");
  const user = await who.json();
  if (!user?.id) throw new Refusal(401, "Please sign in again.");

  const rows = await db(`sales_reps?user_id=${eq(user.id)}&select=*`);
  const rep = rows?.[0] as Rep | undefined;
  if (!rep) throw new Refusal(403, "This login isn't set up for the dialer. Ask Danny to add you.");
  if (!rep.active) throw new Refusal(403, "Your dialer access is turned off. Talk to Danny.");
  return rep;
}

function adminOnly(rep: Rep) {
  if (rep.role !== "admin") throw new Refusal(403, "Only an admin can do that.");
}

/**
 * Fixed-window rate limit per user and bucket.
 *
 * Fails open if the counter itself is unreachable: the limit exists to stop a stuck loop or a
 * stolen session hammering Notion, and refusing every honest save because the counter table had
 * a hiccup would be the worse failure in the middle of a calling session.
 */
async function limit(rep: Rep, bucket: string, max: number, windowSeconds: number) {
  let ok = true;
  try {
    ok = await rpc("sales_rate_hit", { uid: rep.user_id, bucket_name: bucket, max_hits: max, window_seconds: windowSeconds });
  } catch (err) {
    console.error("Rate counter unavailable", String(err));
  }
  if (ok === false) throw new Refusal(429, "That's a lot of requests at once. Wait a minute and try again.");
}

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

/**
 * Pinned. Under 2026-12-01 a data source query returns only the title column unless every other
 * column is named in filter_properties -- every lead would arrive with no phone number.
 */
const NOTION_VERSION = "2025-09-03";
const DATA_SOURCE = () => secret("NOTION_CALL_TRACKER_ID") || "41744e33-caf6-8119-9d46-000ba1b3efb2";

async function notion(path: string, opts: { method?: string; body?: unknown } = {}): Promise<any> {
  const token = secret("NOTION_TOKEN", "Notion token", "NOTION_API_KEY");
  if (!token) throw new Refusal(500, "The dialer isn't connected to Notion yet (NOTION_TOKEN is missing).");

  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`https://api.notion.com/v1/${path}`, {
      method: opts.method || "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    if (r.ok) return await r.json();

    const detail = await r.json().catch(() => ({}));
    const code = String(detail?.code || "");
    // Retry what Notion says is temporary, a few times, honouring Retry-After but never waiting
    // long: a rep is standing there with the phone in their hand.
    const retryable = (r.status === 429 && code !== "public_api_request_blocked") || r.status >= 500;
    if (retryable && attempt < 2) {
      const wait = Math.min(8, Number(r.headers.get("Retry-After")) || attempt + 1);
      await new Promise((ok) => setTimeout(ok, wait * 1000 + Math.random() * 300));
      continue;
    }
    console.error("Notion", r.status, path, JSON.stringify(detail).slice(0, 400));
    if (r.status === 404) throw new Refusal(404, "Notion can't find that lead. Is the Call Tracker shared with the QuickTurn integration?");
    if (r.status === 401) throw new Refusal(502, "Notion rejected the dialer's key. Check NOTION_TOKEN.");
    if (r.status === 429) throw new Refusal(503, "Notion is rate-limiting us right now. Wait a minute and try again.");
    if (r.status === 403) throw new Refusal(502, "Notion refused the request (" + (detail?.message || "403") + ").");
    throw new Refusal(502, "Notion said: " + String(detail?.message || r.status).slice(0, 200));
  }
}

/** The Call Tracker's schema, kept for ten minutes per function instance. */
let schemaCache: { at: number; schema: any } | null = null;
async function schema(force = false): Promise<any> {
  if (!force && schemaCache && Date.now() - schemaCache.at < 10 * 60_000) return schemaCache.schema;
  const s = await notion(`data_sources/${DATA_SOURCE()}`);
  schemaCache = { at: Date.now(), schema: s };
  return s;
}
const types = async (): Promise<Record<string, string>> => typesOf(await schema()) as Record<string, string>;

/**
 * Whether a name can be filtered on in Assigned To. An option added in Notion a minute ago is not
 * in a cached schema yet, so a miss is checked again against a fresh one before it counts. A column
 * that is not a select (people, text) has no option list, so every name passes.
 */
async function isAssignee(name: string): Promise<boolean> {
  const has = (s: any) => {
    const prop = s?.properties?.[FIELDS.assignedTo];
    if (!prop || !["select", "multi_select", "status"].includes(prop.type)) return true;
    return optionsOf(prop).includes(name);
  };
  return has(await schema()) || has(await schema(true));
}

/** Every page a filter matches, up to `max`. */
async function queryAll(filter: unknown, max: number, sorts?: unknown[]): Promise<{ pages: any[]; complete: boolean }> {
  const pages: any[] = [];
  let cursor: string | undefined;
  while (pages.length < max) {
    const body: Record<string, unknown> = { filter, page_size: Math.min(100, max - pages.length) };
    if (sorts) body.sorts = sorts;
    if (cursor) body.start_cursor = cursor;
    const res = await notion(`data_sources/${DATA_SOURCE()}/query`, { method: "POST", body });
    pages.push(...(res.results || []));
    if (!res.has_more || !res.next_cursor) return { pages, complete: true };
    cursor = res.next_cursor;
  }
  return { pages, complete: false };
}

const statusFilter = (t: Record<string, string>, names: string[], includeEmpty: boolean) => ({
  or: [
    ...names.map((s) => choiceFilter(FIELDS.status, t[FIELDS.status], { equals: s })),
    ...(includeEmpty ? [choiceFilter(FIELDS.status, t[FIELDS.status], { is_empty: true })] : []),
  ],
});

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

/** How old one rep's cached slice may get before the next queue load refreshes it. */
const FRESH_SECONDS = 240;
/** Most leads one rep can hold in the cache. Ten Notion pages. */
const MAX_LEADS = 1000;

const leadRow = (l: ReturnType<typeof leadFromPage>, at: string) => ({
  page_id: l.pageId, assigned_to: l.assignedTo || null, url: l.url, business: l.business, owner: l.owner,
  phone: l.phone, city: l.city, state: l.state, email: l.email, website: l.website, status: l.status,
  notes: l.notes, last_called: l.lastCalled, follow_up: l.followUp, best: l.best, mobile: l.mobile,
  notion_edited_at: l.editedAt, synced_at: at,
});

const rowLead = (r: any) => ({
  pageId: r.page_id, url: r.url || "", business: r.business || "", owner: r.owner || "", phone: r.phone || "",
  city: r.city || "", state: r.state || "", email: r.email || "", website: r.website || "",
  status: r.status || "", notes: r.notes || "", lastCalled: r.last_called, followUp: r.follow_up,
  assignedTo: r.assigned_to || "", best: !!r.best, mobile: !!r.mobile,
});

async function upsertLeads(rows: any[]) {
  for (let i = 0; i < rows.length; i += 200) {
    await db("sales_leads?on_conflict=page_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows.slice(i, i + 200)),
    });
  }
}

/**
 * Refresh one rep's slice of the cache from Notion, if it is stale and nobody else is already
 * doing it. Pulls the leads still in play -- uncalled, or in a follow-up status -- and drops
 * cached rows Notion no longer gives back (reassigned, finished, deleted).
 */
async function syncRep(name: string, force = false): Promise<{ ran: boolean; error?: string }> {
  const claimed = await rpc("sales_claim_sync", { rep: name, fresh_seconds: FRESH_SECONDS, force });
  if (!claimed) return { ran: false };

  const started = new Date().toISOString();
  try {
    // A name that is not an Assigned To option has no leads by definition -- and asking Notion
    // anyway is an error ("select option not found"), not an empty list. An admin like Koby,
    // who need not be an option, would otherwise see "Can't load your leads" instead of none.
    if (!(await isAssignee(name))) {
      await db(`sales_leads?assigned_to=${eq(name)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      await db(`sales_sync?assigned_to=${eq(name)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ synced_at: new Date().toISOString(), running_since: null, last_error: null }),
      });
      return { ran: true };
    }

    const t = await types();
    const filter = {
      and: [
        choiceFilter(FIELDS.assignedTo, t[FIELDS.assignedTo], { equals: name }),
        statusFilter(t, [NOT_CALLED, ...FOLLOW_UP_STATUSES], true),
      ],
    };
    const { pages, complete } = await queryAll(filter, MAX_LEADS);
    await upsertLeads(pages.map((p) => leadRow(leadFromPage(p), started)));
    // Only prune after a complete read: a truncated one would delete leads that simply did not fit.
    if (complete) {
      await db(`sales_leads?assigned_to=${eq(name)}&synced_at=lt.${encodeURIComponent(started)}`, {
        method: "DELETE", headers: { Prefer: "return=minimal" },
      });
    }
    await db(`sales_sync?assigned_to=${eq(name)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ synced_at: new Date().toISOString(), running_since: null, last_error: null }),
    });
    return { ran: true };
  } catch (err) {
    const message = err instanceof Refusal ? err.message : "Couldn't refresh from Notion.";
    console.error("Sync failed", name, String(err));
    await db(`sales_sync?assigned_to=${eq(name)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ running_since: null, last_error: message.slice(0, 300) }),
    }).catch(() => {});
    return { ran: true, error: message };
  }
}

async function callsToday(name: string): Promise<number> {
  const rows = await db(`sales_calls?rep_name=${eq(name)}&call_date=eq.${today()}&select=id&limit=2000`);
  return Array.isArray(rows) ? rows.length : 0;
}

// ---------------------------------------------------------------------------
// Rep actions
// ---------------------------------------------------------------------------

async function me(rep: Rep) {
  const [script, count] = await Promise.all([
    db("sales_script?id=eq.script&select=data,updated_at").catch(() => []),
    callsToday(rep.name),
  ]);
  return json({
    rep: { name: rep.name, email: rep.email, role: rep.role, dailyGoal: rep.daily_goal },
    script: script?.[0]?.data ?? null,
    todayCount: count,
    today: today(),
  });
}

/**
 * Both queues for the rep, from the cache, refreshing it first when it is stale.
 *
 * An admin may pass `as` to see another rep's queue -- read-only in effect, since the screen they
 * get still saves as whoever is signed in and the save checks ownership for reps only.
 */
async function queue(rep: Rep, body: Record<string, unknown>) {
  let name = rep.name;
  if (body.as && body.as !== rep.name) {
    adminOnly(rep);
    name = String(body.as);
    const known = await db(`sales_reps?name=${eq(name)}&select=name`);
    if (!known?.length) throw new Refusal(404, "There's no rep by that name.");
  }

  const force = body.force === true;
  if (force) await limit(rep, "refresh", 4, 60);
  const sync = await syncRep(name, force);

  const [rows, syncRow, count] = await Promise.all([
    db(`sales_leads?assigned_to=${eq(name)}&select=*&limit=${MAX_LEADS}`),
    db(`sales_sync?assigned_to=${eq(name)}&select=synced_at,last_error`),
    callsToday(name),
  ]);
  const leads = (rows || []).map(rowLead);
  const q = queues(leads, today());
  const syncedAt = syncRow?.[0]?.synced_at ?? null;

  // A failed refresh with nothing cached is an error; with a cache it is a warning on a list
  // that still works, which is the whole reason the cache exists.
  if (sync.error && !syncedAt) return json({ error: sync.error }, 502);
  return json({
    new: q.new, followUps: q.followUps, syncedAt, todayCount: count, today: today(),
    warning: sync.error || syncRow?.[0]?.last_error || "",
  });
}

const PAGE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Save & next: Notion first, then the call log, then the calendar and the alert. */
async function save(rep: Rep, body: Record<string, unknown>) {
  await limit(rep, "save", 30, 60);
  const pageId = String(body.pageId || "");
  if (!PAGE_ID.test(pageId)) throw new Refusal(400, "That lead id doesn't look right. Reload and try again.");

  // The cheap check first, from the cache: is this lead one of the rep's?
  const cached = (await db(`sales_leads?page_id=${eq(pageId)}&select=assigned_to`))?.[0];
  if (rep.role !== "admin" && cached?.assigned_to !== rep.name) {
    throw new Refusal(403, "This lead isn't assigned to you.");
  }

  // A double tap, or the phone retrying after a dropped connection, would add the same line to
  // the notes twice. The button is disabled while saving; this covers the network doing it.
  const recent = await db(
    `sales_calls?page_id=${eq(pageId)}&rep_name=${eq(rep.name)}&called_at=gt.${encodeURIComponent(new Date(Date.now() - 20_000).toISOString())}&select=id&limit=1`,
  );
  if (recent?.length) throw new Refusal(409, "That call was already saved a moment ago.");

  // The real check, against Notion itself, which is also where the current notes come from:
  // a note Danny typed into Notion since the last refresh must be kept, not overwritten.
  const page = await notion(`pages/${pageId}`);
  // Only Call Tracker pages, whoever is asking. The integration should be shared with nothing
  // else, but this does not rest on that: an id from anywhere else is refused, admins included.
  const bare = (id: unknown) => String(id || "").replace(/-/g, "").toLowerCase();
  if (bare(page?.parent?.data_source_id) !== bare(DATA_SOURCE())) {
    throw new Refusal(404, "That page isn't a lead in the Call Tracker.");
  }
  const live = leadFromPage(page);
  if (rep.role !== "admin" && live.assignedTo !== rep.name) {
    // Reassigned since the cache was filled. Drop it so it stops appearing in their queue.
    await db(`sales_leads?page_id=${eq(pageId)}`, { method: "DELETE" }).catch(() => {});
    throw new Refusal(403, "This lead has been reassigned, so it wasn't saved. Reload to get your current list.");
  }

  const day = today();
  const plan: any = planSave({ input: body, lead: live, today: day, rep: rep.name });
  if (plan.error) throw new Refusal(400, plan.error);

  // The call log row goes in first, as a claim on this attempt. The phone sends the same
  // attempt id on every retry of one save, so a retry whose first try did reach Notion (the reply
  // was what got lost) hits the unique index here and is told it saved, instead of adding the
  // note a second time. If Notion then refuses, the claim is taken back so a retry can run.
  const attemptId = typeof body.attemptId === "string" && /^[\w-]{8,64}$/.test(body.attemptId) ? body.attemptId : null;
  let callId: number | null = null;
  try {
    const rows = await db("sales_calls", {
      method: "POST", headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        call_date: day, rep_id: rep.user_id, rep_name: rep.name, page_id: pageId, business: live.business,
        outcome: plan.outcome, status_saved: plan.status, notes: plan.note || null,
        follow_up: plan.followUp, follow_up_time: plan.followUpTime, attempt_id: attemptId,
      }),
    });
    callId = rows?.[0]?.id ?? null;
  } catch (err) {
    if (/409|23505/.test(String(err))) throw new Refusal(409, "That call was already saved.");
    // Any other failure only costs the log line; it must not stop the save to Notion.
    console.error("Call log insert failed", pageId, String(err));
  }

  let updated: any;
  try {
    updated = await notion(`pages/${pageId}`, { method: "PATCH", body: { properties: savePatch(plan, await types()) } });
  } catch (err) {
    if (callId) await db(`sales_calls?id=eq.${callId}`, { method: "DELETE", headers: { Prefer: "return=minimal" } }).catch(() => {});
    throw err;
  }
  const after = leadFromPage(updated);
  await upsertLeads([leadRow(after, new Date().toISOString())]).catch((e) => console.error("Cache update failed", String(e)));

  const [calendar, alert] = await Promise.all([
    plan.calendar ? addToCalendar(live, plan, rep.name) : Promise.resolve(null),
    plan.alert ? alertWithinBudget(rep, live, plan) : Promise.resolve(null),
  ]);

  if (callId && (calendar || alert)) {
    await db(`sales_calls?id=eq.${callId}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        calendar_event_id: calendar?.id ?? null, calendar_error: calendar?.error ?? null,
        alert_error: alert?.error ?? null,
      }),
    }).catch(() => {});
  }

  return json({
    ok: true,
    saved: {
      pageId, business: live.business, status: plan.status, outcome: plan.outcome,
      followUp: plan.followUp, followUpTime: plan.followUpTime, clearedFollowUp: plan.clearFollowUp,
    },
    calendar: calendar ? { ok: !calendar.error, error: calendar.error || "" } : null,
    alert: alert ? { ok: !alert.error, error: alert.error || "" } : null,
    todayCount: await callsToday(rep.name).catch(() => null),
  });
}

// ---------------------------------------------------------------------------
// Google Calendar
// ---------------------------------------------------------------------------

const b64url = (input: Uint8Array | string) => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

let googleToken: { token: string; until: number } | null = null;

/** An access token for the service account, by the OAuth2 JWT-bearer flow. */
async function googleAccessToken(): Promise<string> {
  if (googleToken && googleToken.until > Date.now() + 60_000) return googleToken.token;
  const raw = secret("GOOGLE_SERVICE_ACCOUNT_JSON", "Google service account");
  if (!raw) throw new Error("Google Calendar isn't set up (GOOGLE_SERVICE_ACCOUNT_JSON is missing)");
  const key = JSON.parse(raw);

  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64url(JSON.stringify({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/calendar.events",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));

  const pem = String(key.private_key || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const signer = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(unsigned)));

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(sig)}`,
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error(`Google sign-in failed (${d.error_description || d.error || r.status})`);
  googleToken = { token: d.access_token, until: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return googleToken.token;
}

/** Never throws: the lead is already saved, and a calendar failure is reported, not fatal. */
async function addToCalendar(lead: any, plan: any, rep: string): Promise<{ id?: string; error?: string }> {
  try {
    const token = await googleAccessToken();
    const cal = encodeURIComponent(secret("GOOGLE_CALENDAR_ID") || "getquickturn@gmail.com");
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${cal}/events?sendUpdates=none`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(calendarEvent({ lead, plan, tz: TZ, rep })),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("Calendar insert failed", r.status, JSON.stringify(d).slice(0, 300));
      const why = r.status === 403 || r.status === 404
        ? "the QuickTurn calendar isn't shared with the dialer's Google account"
        : (d?.error?.message || String(r.status));
      return { error: `Couldn't add it to Google Calendar (${why}). Add it by hand.` };
    }
    return { id: d.id };
  } catch (err) {
    console.error("Calendar error", String(err));
    return { error: `Couldn't add it to Google Calendar (${String((err as Error)?.message || err).slice(0, 120)}). Add it by hand.` };
  }
}

// ---------------------------------------------------------------------------
// Telling Danny
// ---------------------------------------------------------------------------

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/**
 * Alerts go to Danny's own phone through the A2P line, which costs money per text and has a
 * registration to protect. Twelve an hour per rep is far more real Interested leads than anyone
 * gets; past that, the save still goes through and the rep is told to message Danny themselves.
 */
async function alertWithinBudget(rep: Rep, lead: any, plan: any): Promise<{ error?: string }> {
  let ok = true;
  try {
    ok = await rpc("sales_rate_hit", { uid: rep.user_id, bucket_name: "alert", max_hits: 12, window_seconds: 3600 });
  } catch (err) {
    console.error("Alert counter unavailable", String(err));
  }
  if (ok === false) return { error: "Danny wasn't alerted (too many alerts this hour). Message him yourself." };
  return await sendAlert(lead, plan, rep.name);
}

/** Text and/or email every alert destination. Never throws; reports what did not go. */
async function sendAlert(lead: any, plan: any, rep: string): Promise<{ error?: string }> {
  const text = alertText({ lead, plan, rep });
  const phones = list(secret("SALES_ALERT_PHONES")).filter((p) => /^\+1\d{10}$/.test(p));
  const emails = list(secret("SALES_ALERT_EMAILS")).filter((e) => /^\S+@\S+\.\S+$/.test(e));
  if (!phones.length && !emails.length) {
    console.error("No SALES_ALERT_PHONES or SALES_ALERT_EMAILS set; nobody was told about", lead.business);
    return { error: "Nobody was alerted (no alert number or email is set up). Tell Danny yourself." };
  }

  const failures: string[] = [];

  const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID");
  const tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
  for (const to of phones) {
    if (!sid || !tok) { failures.push("text (Twilio keys missing)"); break; }
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { Authorization: "Basic " + btoa(`${sid}:${tok}`), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        To: to, Body: text,
        MessagingServiceSid: secret("TWILIO_MESSAGING_SERVICE_SID") || "MG4be66452cab58c2fb7ac51a0ca8f0c0e",
      }),
    });
    if (!r.ok) { console.error("Alert text failed", r.status, (await r.text()).slice(0, 200)); failures.push("text"); }
  }

  if (emails.length) {
    const key = secret("RESEND_API_KEY", "Resend API key");
    if (!key) failures.push("email (RESEND_API_KEY missing)");
    else {
      const from = secret("SALES_FROM_EMAIL") || secret("INVOICE_FROM_EMAIL", "Invoice from email") || "QuickTurn <invoices@getquickturn.com>";
      // The email can carry the Notion link; only texts are bound by the no-links registration.
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from, to: emails,
          subject: `${plan.status}: ${lead.business || "a lead"}${rep ? ` (from ${rep})` : ""}`,
          text: text + (lead.url ? `\n\nLead: ${lead.url}` : ""),
        }),
      });
      if (!r.ok) { console.error("Alert email failed", r.status, (await r.text()).slice(0, 200)); failures.push("email"); }
    }
  }

  return failures.length ? { error: `Danny's alert didn't go out (${failures.join(", ")}). Tell him yourself.` } : {};
}

// ---------------------------------------------------------------------------
// Admin actions
// ---------------------------------------------------------------------------

/** The states, the Assigned To names, and the reps, for the admin screens. */
async function options(rep: Rep) {
  adminOnly(rep);
  const s = await schema();
  const reps = await db("sales_reps?select=user_id,email,name,role,active,daily_goal&order=name");
  return json({
    states: optionsOf(s.properties?.[FIELDS.state]).sort(),
    assignees: optionsOf(s.properties?.[FIELDS.assignedTo]),
    reps,
  });
}

/**
 * Uncalled leads with a phone number -- the pool assigning draws from. With no `from`, the
 * unassigned ones; with a `from`, the ones assigned to that name (a reassign). Only uncalled
 * leads ever move: a follow-up stays with the rep who had the conversation.
 */
async function poolFilter(state: string, from = "") {
  const t = await types();
  const parts: unknown[] = [
    statusFilter(t, [NOT_CALLED], true),
    choiceFilter(FIELDS.assignedTo, t[FIELDS.assignedTo], from ? { equals: from } : { is_empty: true }),
  ];
  if (state) parts.push(choiceFilter(FIELDS.state, t[FIELDS.state], { equals: state }));
  if (t[FIELDS.phone] === "phone_number") parts.push({ property: FIELDS.phone, phone_number: { is_not_empty: true } });
  return { and: parts };
}

const poolSorts = async () => {
  const t = await types();
  const out: unknown[] = [];
  if (t[FIELDS.best] === "checkbox") out.push({ property: FIELDS.best, direction: "descending" });
  if (t[FIELDS.mobile] === "checkbox") out.push({ property: FIELDS.mobile, direction: "descending" });
  return out;
};

/**
 * The state and the "from" name of an assign. A state is required when handing out unassigned
 * leads (the whole tracker at once is never what's meant); a reassign may take every state, as
 * when a rep leaves. `from` has to be an Assigned To option, or Notion refuses the filter.
 */
async function poolArgs(body: Record<string, unknown>) {
  const state = String(body.state || "");
  const from = String(body.from || "");
  if (from && !(await isAssignee(from))) throw new Refusal(400, `"${from}" isn't an Assigned To option in the Call Tracker.`);
  if (!state && !from) throw new Refusal(400, "Pick a state.");
  return { state, from };
}

async function assignPreview(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  await limit(rep, "assign", 20, 60);
  const { state, from } = await poolArgs(body);
  const { pages, complete } = await queryAll(await poolFilter(state, from), 100);
  return json({ available: pages.length, more: !complete });
}

/** Hand `count` leads from a state to a rep, best first calls first. One Notion update each. */
async function assign(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  await limit(rep, "assign", 20, 60);
  const to = String(body.rep || "");
  const count = Math.floor(Number(body.count));
  const { state, from } = await poolArgs(body);
  if (!(count >= 1 && count <= 100)) throw new Refusal(400, "Assign between 1 and 100 leads at a time.");
  if (from && from === to) throw new Refusal(400, `Those leads are already ${to}'s. Pick someone else to give them to.`);

  const target = (await db(`sales_reps?name=${eq(to)}&select=name,active`))?.[0];
  if (!target) throw new Refusal(400, "Pick a rep.");
  if (!target.active) throw new Refusal(400, `${to} is turned off. Turn them back on before giving them leads.`);

  const t = await types();
  const { pages } = await queryAll(await poolFilter(state, from), count, await poolSorts());

  // Notion averages three requests a second per integration. Two at a time stays under it and
  // still assigns fifty leads in well under a minute.
  const assigned: any[] = [];
  const failed: string[] = [];
  const work = [...pages];
  const at = new Date().toISOString();
  await Promise.all([0, 1].map(async () => {
    for (let page = work.shift(); page; page = work.shift()) {
      try {
        const updated = await notion(`pages/${page.id}`, { method: "PATCH", body: { properties: assignPatch(to, t) } });
        assigned.push(leadRow(leadFromPage(updated), at));
      } catch (err) {
        failed.push(leadFromPage(page).business || page.id);
        console.error("Assign failed", page.id, String(err));
      }
    }
  }));
  await upsertLeads(assigned);

  return json({ assigned: assigned.length, failed, asked: count, found: pages.length });
}

/** Per rep: calls per day, outcomes, leads left, conversions and commission. */
async function stats(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  const days = Math.min(90, Math.max(1, Math.floor(Number(body.days) || 14)));
  const day = today();
  const from = addDays(day, -(days - 1));

  const [reps, calls, setups, conversions, leads, syncs, recent] = await Promise.all([
    db("sales_reps?select=name,role,active,daily_goal&order=name"),
    db(`sales_calls?call_date=gte.${from}&select=rep_name,call_date,outcome&limit=20000`),
    // Every lead a rep ever got to Setting up, all time: that is who brought the mechanic in.
    db("sales_calls?outcome=eq.Setting%20up&select=rep_name,page_id,business,called_at&order=called_at.asc&limit=5000"),
    db("sales_conversions?select=*"),
    db(`sales_leads?select=assigned_to,status,phone,follow_up,last_called&limit=20000`),
    db("sales_sync?select=assigned_to,synced_at"),
    db("sales_calls?select=called_at,rep_name,business,outcome,notes,follow_up&order=called_at.desc&limit=50"),
  ]);

  const out = (reps || []).map((r: any) => {
    const mine = (calls || []).filter((c: any) => c.rep_name === r.name);
    const perDay: Record<string, number> = {};
    for (let i = 0; i < days; i++) perDay[addDays(from, i)] = 0;
    const outcomes: Record<string, number> = Object.fromEntries(OUTCOMES.map((o: any) => [o.key, 0]));
    for (const c of mine) {
      perDay[c.call_date] = (perDay[c.call_date] || 0) + 1;
      outcomes[c.outcome] = (outcomes[c.outcome] || 0) + 1;
    }

    const myLeads = (leads || []).filter((l: any) => l.assigned_to === r.name).map(rowLeadLite);
    const q = queues(myLeads, day);

    // First Setting up per lead wins, so a lead two reps both touched credits whoever set it up.
    const seen = new Set<string>();
    const setUp = (setups || []).filter((c: any) => {
      if (seen.has(c.page_id)) return false;
      seen.add(c.page_id);
      return true;
    }).filter((c: any) => c.rep_name === r.name);
    const conv = new Map((conversions || []).map((c: any) => [c.page_id, c]));
    const paid = (conversions || []).filter((c: any) => c.rep_name === r.name);

    return {
      name: r.name, role: r.role, active: r.active, dailyGoal: r.daily_goal,
      callsTotal: mine.length,
      perDay,
      outcomes,
      leadsLeft: q.new.length,
      followUpsDue: q.followUps.length,
      syncedAt: (syncs || []).find((s: any) => s.assigned_to === r.name)?.synced_at ?? null,
      settingUp: setUp.map((c: any) => ({
        pageId: c.page_id, business: c.business, on: String(c.called_at).slice(0, 10),
        firstPaidOn: (conv.get(c.page_id) as any)?.first_paid_on ?? null,
        paidOutOn: (conv.get(c.page_id) as any)?.paid_out_on ?? null,
      })),
      paying: paid.length,
      commissionEarned: paid.length * COMMISSION_PER_MECHANIC,
      commissionOwed: paid.filter((c: any) => !c.paid_out_on).length * COMMISSION_PER_MECHANIC,
    };
  });

  return json({ from, to: day, days, reps: out, recent: recent || [] });
}

const rowLeadLite = (r: any) => ({
  status: r.status || "", phone: r.phone || "", followUp: r.follow_up, lastCalled: r.last_called,
});

/**
 * Mark a set-up lead's first payment (commission now owed), or that the rep was paid for it.
 *
 * Credit goes to the rep who logged Setting up first, not to whoever holds the lead today: the
 * lead may be reassigned for support later, and the rep who brought them in is the one owed.
 */
async function conversion(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  const pageId = String(body.pageId || "");
  if (!PAGE_ID.test(pageId)) throw new Refusal(400, "That lead id doesn't look right.");
  const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

  if (body.firstPaidOn === null) {
    await db(`sales_conversions?page_id=${eq(pageId)}`, { method: "DELETE" });
    return json({ ok: true });
  }

  const first = (await db(`sales_calls?page_id=${eq(pageId)}&outcome=eq.Setting%20up&select=rep_name,business&order=called_at.asc&limit=1`))?.[0];
  if (!first) throw new Refusal(400, "No rep has marked that lead Setting up, so there's nobody to credit.");

  const row: Record<string, unknown> = { page_id: pageId, rep_name: first.rep_name, business: first.business, marked_by: rep.user_id };
  if (isDate(body.firstPaidOn)) row.first_paid_on = body.firstPaidOn;
  if (body.paidOutOn === null || isDate(body.paidOutOn)) row.paid_out_on = body.paidOutOn;
  if (!row.first_paid_on) {
    const existing = (await db(`sales_conversions?page_id=${eq(pageId)}&select=first_paid_on`))?.[0];
    if (!existing) throw new Refusal(400, "Mark the first payment before marking the rep paid.");
  }
  await db("sales_conversions?on_conflict=page_id", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(row),
  });
  return json({ ok: true });
}

async function repsList(rep: Rep) {
  adminOnly(rep);
  return json({ reps: await db("sales_reps?select=user_id,email,name,role,active,daily_goal,created_at&order=name") });
}

const NAME = /^[\p{L}][\p{L} .'-]{0,39}$/u;

async function authAdmin(path: string, opts: { method?: string; body?: unknown } = {}) {
  const r = await fetch(`${SUPA_URL}/auth/v1/admin/${path}`, {
    method: opts.method || "GET",
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`auth admin ${r.status} ${String(d?.msg || d?.message || "").slice(0, 200)}`);
  return d;
}

/**
 * Add a rep: make (or find) their login, and give them a row.
 *
 * A rep's name has to be one of the Call Tracker's Assigned To options, because that is the only
 * thing tying a lead to them. An admin need not be (Koby can be an admin without a queue).
 */
async function repAdd(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  await limit(rep, "reps", 20, 60);
  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const role = body.role === "admin" ? "admin" : "rep";
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Refusal(400, "Enter the rep's email.");
  if (!NAME.test(name)) throw new Refusal(400, "Enter the rep's name as it appears in Assigned To.");

  if (role === "rep" && !(await isAssignee(name))) {
    const assignees = optionsOf((await schema()).properties?.[FIELDS.assignedTo]);
    throw new Refusal(400, `"${name}" isn't an Assigned To option in the Call Tracker. Add it there first (it's ${assignees.join(", ") || "empty"} today).`);
  }
  // Two plain eq() lookups rather than one or=(...) filter: an email may legally contain the
  // commas and brackets that or=() parses as structure.
  const [byName, byEmail] = await Promise.all([
    db(`sales_reps?name=${eq(name)}&select=name,email`),
    db(`sales_reps?email=${eq(email)}&select=name,email`),
  ]);
  const taken = [...(byName || []), ...(byEmail || [])];
  if (taken.length) throw new Refusal(409, `${taken[0].name} (${taken[0].email}) is already set up.`);

  // The login is flagged in app_metadata (which only the service role can write) BEFORE the row
  // exists. is_sales_rep_only() falls back to that flag when there is no row, so a login whose
  // row never got written, or was deleted, is still shut out of the invoice app's data.
  const meta = { app_metadata: { sales_rep: role === "rep" } };
  let userId: string | null = await rpc("sales_user_id_for", { addr: email });
  let created = false;
  if (!userId) {
    const made = await authAdmin("users", { method: "POST", body: { email, email_confirm: true, ...meta } });
    userId = made?.id || made?.user?.id || null;
    created = true;
  } else {
    // An earlier rep with this email may have been turned off and deleted from the table.
    await authAdmin(`users/${userId}`, { method: "PUT", body: { ban_duration: "none", ...meta } });
  }
  if (!userId) throw new Refusal(502, "Couldn't create a login for that email.");

  try {
    await db("sales_reps", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ user_id: userId, email, name, role, active: true }),
    });
  } catch (err) {
    // Don't leave a login behind that nobody set up.
    if (created) await authAdmin(`users/${userId}`, { method: "DELETE" }).catch(() => {});
    console.error("Rep insert failed", String(err));
    throw new Refusal(409, "Couldn't add that rep (the name or email may have just been taken). Reload and check the list.");
  }
  return json({ ok: true });
}

/** Turn a rep on or off, change their role or daily goal. Their leads stay where they are. */
async function repUpdate(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  await limit(rep, "reps", 20, 60);
  const userId = String(body.userId || "");
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Refusal(400, "Pick a rep.");
  const target = (await db(`sales_reps?user_id=${eq(userId)}&select=*`))?.[0];
  if (!target) throw new Refusal(404, "That rep isn't set up.");

  const patch: Record<string, unknown> = {};
  if (typeof body.active === "boolean") patch.active = body.active;
  if (body.role === "admin" || body.role === "rep") patch.role = body.role;
  if (body.dailyGoal !== undefined) {
    const g = Math.floor(Number(body.dailyGoal));
    if (!(g >= 1 && g <= 500)) throw new Refusal(400, "The daily goal has to be between 1 and 500.");
    patch.daily_goal = g;
  }
  if (userId === rep.user_id && (patch.active === false || patch.role === "rep")) {
    throw new Refusal(400, "You can't turn off or demote yourself. Ask the other admin.");
  }
  if (!Object.keys(patch).length) return json({ ok: true });

  // The flag first, the row second: if the second write fails, the user is left on the locked
  // side, never on the open one. (Promoting to admin is the one case that opens access, and its
  // row change is what is_sales_rep_only() reads first.)
  if (patch.role) {
    try {
      await authAdmin(`users/${userId}`, { method: "PUT", body: { app_metadata: { sales_rep: patch.role === "rep" } } });
    } catch (err) {
      console.error("Flag update failed", userId, String(err));
      throw new Refusal(502, "Couldn't change their role. Try again.");
    }
  }
  await db(`sales_reps?user_id=${eq(userId)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });

  // Ban the login too, so a disabled rep cannot even get a fresh token. The active check in
  // caller() is what stops them immediately; this stops the login itself.
  if (typeof patch.active === "boolean") {
    try {
      await authAdmin(`users/${userId}`, { method: "PUT", body: { ban_duration: patch.active ? "none" : "876000h" } });
    } catch (err) {
      console.error("Ban update failed", userId, String(err));
      return json({ ok: true, warning: "Saved, but their login couldn't be " + (patch.active ? "unlocked" : "locked") + ". They are still blocked from the dialer." });
    }
  }
  return json({ ok: true });
}

/** Check a script's shape and cap its size. Throws a Refusal naming what is wrong. */
function cleanScript(s: any) {
  const str = (v: unknown, max: number) => String(v ?? "").slice(0, max);
  const line = (x: any) => ({ say: str(x?.say, 3000), tip: str(x?.tip, 1500), close: x?.close === true });
  if (!s || !Array.isArray(s.steps) || !Array.isArray(s.objections)) throw new Refusal(400, "The script needs steps and objections.");
  if (s.steps.length < 1 || s.steps.length > 30) throw new Refusal(400, "Keep the script between 1 and 30 steps.");
  if (s.objections.length > 40) throw new Refusal(400, "Keep it to 40 objections.");
  const steps = s.steps.map((x: any) => ({ title: str(x?.title, 80).trim(), ...line(x), isClose: x?.isClose === true }));
  if (steps.some((x: any) => !x.title)) throw new Refusal(400, "Every step needs a title.");
  if (steps.filter((x: any) => x.isClose).length > 1) throw new Refusal(400, "Only one step can be the close.");
  const objections = s.objections.map((x: any) => ({
    q: str(x?.q, 120).trim(), ...line(x),
    branches: (Array.isArray(x?.branches) ? x.branches.slice(0, 8) : []).map((b: any) => ({ q: str(b?.q, 120).trim(), ...line(b) })),
  }));
  if (objections.some((x: any) => !x.q || x.branches.some((b: any) => !b.q))) throw new Refusal(400, "Every objection needs its wording.");
  return { steps, objections };
}

async function scriptSave(rep: Rep, body: Record<string, unknown>) {
  adminOnly(rep);
  await limit(rep, "script", 20, 60);
  if (body.script === null) {
    await db("sales_script?id=eq.script", { method: "DELETE" });
    return json({ ok: true, script: null });
  }
  const data = cleanScript(body.script);
  await db("sales_script?on_conflict=id", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ id: "script", data, updated_at: new Date().toISOString(), updated_by: rep.user_id }),
  });
  return json({ ok: true, script: data });
}

// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  try {
    if (!SUPA_URL || !SERVICE || !ANON) return json({ error: "The dialer's server isn't configured." }, 500);
    const rep = await caller(req);
    await limit(rep, "all", 240, 60);

    const body = await req.json().catch(() => ({}));
    switch (body?.action) {
      case "me": return await me(rep);
      case "queue": return await queue(rep, body);
      case "save": return await save(rep, body);
      case "options": return await options(rep);
      case "assign-preview": return await assignPreview(rep, body);
      case "assign": return await assign(rep, body);
      case "stats": return await stats(rep, body);
      case "conversion": return await conversion(rep, body);
      case "reps": return await repsList(rep);
      case "rep-add": return await repAdd(rep, body);
      case "rep-update": return await repUpdate(rep, body);
      case "script-save": return await scriptSave(rep, body);
      default: return json({ error: "Unknown request." }, 400);
    }
  } catch (err) {
    if (err instanceof Refusal) return json({ error: err.message }, err.status);
    console.error("sales-dialer failed", err);
    return json({ error: "Something went wrong on the server. Try again." }, 500);
  }
});
