// QuickTurn: draft-invoice (Supabase Edge Function)
// Turns a mechanic's job notes + receipt photos into structured invoice data with Claude.
//
// Secrets to set in Supabase (Edge Functions > Secrets):
//   ANTHROPIC_API_KEY   your Anthropic API key (never put this in the website code)
//   ALLOWED_EMAILS      comma-separated emails allowed to use it, e.g. getquickturn@gmail.com,danny@example.com
//   ANTHROPIC_MODEL     optional; defaults to claude-opus-5. Must be one of KNOWN_MODELS below
//   DEEPGRAM_API_KEY    turns texted voice memos into text
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN   to download texted photos and voice memos, and to text invoices back
//   TWILIO_MESSAGING_SERVICE_SID   optional; defaults to the "QuickTurn Texting" service
//
//   AUTO_SETTLE_MINUTES  optional; defaults to 3. How long a mechanic's texts must stop arriving
//                        before the automation treats the batch as finished
//
// Jobs: draft an invoice (default), {action:"send"} to text a finished invoice image to a
// mechanic, {action:"email"}, {action:"media"}, {action:"ask-missing"} to text a mechanic what a
// job still needs, and two the scheduler calls with the CRON_SECRET
// header -- {action:"waiting-alert"} and {action:"auto-process"}.
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by Supabase automatically.

// The missing-field rules, shared with the app by test rather than by import -- see the header
// of required.js for why a copy of them lives under supabase/.
import { askable, askText, missingFields } from "../_shared/required.js";

// Find a secret even if it was saved with spaces, different capitals, or a small typo.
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

const SCHEMA = {
  type: "object",
  properties: {
    billTo: { type: "string", description: "Customer or company being billed" },
    billContact: { type: "string" },
    billAddress: { type: "string" },
    po: { type: "string", description: "Customer PO number" },
    noPo: { type: "boolean", description: "True only when the notes explicitly say there is no PO, none is needed, or it's a cash job (e.g. \"no PO\", \"cash job\", \"he doesn't use POs\"). False -- never guessed true -- when the notes simply never bring up a PO; that case needs a person to decide, not the model." },
    date: { type: "string", description: "Job date as YYYY-MM-DD, or empty" },
    unit: { type: "string", description: "Fleet unit / truck number" },
    vehicle: { type: "string", description: "Year make model" },
    vin: { type: "string" },
    mileage: { type: "string" },
    work: { type: "string", description: "1-3 short professional sentences describing the work. Never contains a price; every amount belongs in parts or extras." },
    laborHours: { type: "number" },
    laborRate: { type: "number", description: "Hourly labor rate the mechanic stated in these notes, or 0 if not stated" },
    driveHours: { type: "number" },
    roadCall: { type: "boolean", description: "True only if a road call, service call or dispatch is mentioned" },
    afterHours: { type: "boolean", description: "True only if the notes say the call was after hours, at night, on a weekend or holiday, or an emergency call-out" },
    terms: { type: "string", description: "Payment terms the mechanic stated for THIS job, written plainly (\"Net 15\", \"Net 30\", \"Due on receipt\"), or empty when the notes say nothing about when it is due" },
    parts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          desc: { type: "string" },
          qty: { type: "number" },
          cost: { type: "number", description: "What the mechanic paid per item, before markup. 0 when the customer supplied it" },
          customerSupplied: { type: "boolean", description: "True when the customer bought or brought this part themselves" },
        },
        required: ["desc", "qty", "cost", "customerSupplied"],
        additionalProperties: false,
      },
    },
    extras: {
      type: "array",
      items: {
        type: "object",
        properties: { desc: { type: "string" }, amount: { type: "number" } },
        required: ["desc", "amount"],
        additionalProperties: false,
      },
    },
    note: { type: "string", description: "Recommendations for future work" },
    questions: { type: "array", items: { type: "string" }, description: "Anything unclear the mechanic should confirm" },
  },
  // Strict tool use requires every property listed and no extras allowed. The model fills unknowns
  // with "" or 0 — the prompt tells it to — and anything genuinely missing goes in `questions`
  // rather than being guessed at.
  required: [
    "billTo", "billContact", "billAddress", "po", "noPo", "date", "unit", "vehicle", "vin", "mileage",
    "work", "laborHours", "laborRate", "driveHours", "roadCall", "afterHours", "terms", "parts", "extras", "note",
    "questions",
  ],
  additionalProperties: false,
};

const SYSTEM = `You turn a mobile diesel mechanic's job notes and parts-receipt photos into invoice data.
Rules:
- Use only what the notes and receipts show. Never invent customers, prices, hours or parts.
- Parts "cost" is what the mechanic paid per item (his cost, before markup). QuickTurn adds the markup and sales tax itself, so never add markup or tax, and ignore receipt tax lines and totals; list each part.
- Every amount of money in the notes becomes a line item: a part in "parts", anything else in
  "extras". "Work" describes what was done and must never contain a price. "$30 in oil" is a
  part costing 30, not a sentence; "charged him 150 for the road call" sets roadCall and, if
  the fee differs from his usual, an extra. A price left in "work" is never billed.
- If a price covers several items ("3 gallons of coolant, $72"), divide it so "cost" is per item.
- Set "customerSupplied" true for a part the customer bought or brought themselves ("he had the
  starter", "customer supplied the filter"), and leave its cost 0 -- they already paid for it.
  If parts are mentioned and the notes do not say who bought them, assume the mechanic did and
  ask in "questions".
- Convert minutes to hours (40 min = 0.67).
- "afterHours" is true for an after-hours, night, weekend, holiday or emergency call-out. It is a
  separate charge QuickTurn adds from the mechanic's settings, so do not also put it in "extras"
  unless the notes give it a price different from his usual. An emergency road call also sets roadCall.
- "terms" is only for payment terms the notes give for this job ("net 15", "due in 30 days" -> "Net 30",
  "two weeks" -> "Net 14", "due on receipt"). Leave it empty when the notes say nothing about it;
  the mechanic's usual terms apply then. A deposit or amount already paid is not terms; it goes in
  "extras" as a negative amount.
- Set "noPo" true only when the notes actually say there is no PO, none is needed, or it's a cash
  job. If the notes simply never mention a PO at all, leave both "po" empty and "noPo" false --
  silence is not the same as "no PO," and the invoice can't go out either way without a person
  looking at it, but only a real answer should make that person's job disappear.
- If something is missing or unclear, leave it empty or 0 and add a short question to "questions".
- Write "work" in plain, professional language a fleet manager would accept.
- If the notes say "today" or "yesterday", work out the date from the date the notes were sent (given below).
- Always answer by calling the invoice_draft tool exactly once. Do not reply with plain text.
- Voice memo transcripts and talk-to-text may mishear words. Fix obvious diesel-repair mishearings from context; if a number, part or customer name is doubtful, ask in "questions" instead of guessing.`;

// A draft is usable only if it has real content (the model sometimes calls the tool with empty input).
// A type predicate rather than a plain boolean so that a `hasContent(draft)` check narrows the
// null away for the code after it. Nothing about the test changed.
function hasContent(d: Record<string, unknown> | null): d is Record<string, unknown> {
  if (!d || typeof d !== "object") return false;
  return !!(String(d.work ?? "").trim() || String(d.billTo ?? "").trim() || Number(d.laborHours) > 0 ||
    (Array.isArray(d.parts) && d.parts.length) || (Array.isArray(d.extras) && d.extras.length));
}

// Models QuickTurn is known to work against. Narrower than "models that exist": the request below
// sends adaptive thinking and strict tool use, which older models reject.
//
// This list exists because of a real incident. The fallback used to be `claude-sonnet-5-5`, which
// is not a model, so any deploy where ANTHROPIC_MODEL was unset or mistyped returned 404 from
// Anthropic on every draft — surfacing to the mechanic as a generic "couldn't draft this" with
// nothing in the logs naming the cause.
const KNOWN_MODELS = ["claude-opus-5", "claude-opus-4-8", "claude-sonnet-5"];
const MODEL = secret("ANTHROPIC_MODEL", "Anthropic Model") || "claude-opus-5";
const MODEL_PROBLEM = KNOWN_MODELS.includes(MODEL)
  ? ""
  : `ANTHROPIC_MODEL is set to "${MODEL}", which QuickTurn doesn't recognise. Use one of: ${KNOWN_MODELS.join(", ")}.`;

// The mechanic's local calendar date, used to resolve "today" and "yesterday" in job notes.
//
// This replaced a hardcoded UTC-7. Measured, that offset was wrong for exactly one hour a day and
// only under daylight saving: a job finished between midnight and 1am local came out dated
// yesterday. Narrow, but the job date is a required field on every invoice, and no fixed offset is
// correct year-round — Mountain time is UTC-7 in winter and UTC-6 in summer. Asking Intl for the
// date in a named zone is right in both.
//
// One timezone for now because all five pilot mechanics are in Utah. When that stops being true
// this belongs on the mechanic's profile, not in the code.
const MECHANIC_TZ = "America/Denver";

function localDate(at: Date | number = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: MECHANIC_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((x) => x.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const MAX_IMAGES = 6;
const MAX_IMAGE_B64 = 3_000_000; // ~2.2 MB per image after the app shrinks it
const OK_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

// Diesel words the transcriber should expect (helps it spell shop terms right).
const KEYTERMS = ["DPF", "DEF", "EGR", "SCR", "turbo", "injector", "actuator", "aftertreatment", "regen",
  "air brake", "slack adjuster", "kingpin", "Cummins", "Detroit", "Paccar", "Freightliner", "Peterbilt", "Kenworth", "reefer"];

async function transcribe(url: string, type: string, auth: Record<string, string>): Promise<string> {
  const key = secret("DEEPGRAM_API_KEY", "deepgram api key");
  if (!key) { console.error("Transcribe: no DEEPGRAM_API_KEY secret found"); return ""; }
  try {
    const audio = await fetch(url, { headers: auth });
    if (!audio.ok) { console.error("Transcribe: couldn't download audio from Twilio", audio.status, JSON.stringify({ hasAuth: !!auth.Authorization })); return ""; }
    const bytes = new Uint8Array(await audio.arrayBuffer());
    console.log("Transcribe: audio", type, bytes.length, "bytes");
    if (bytes.length > 20_000_000) return "";
    const q = new URLSearchParams({ model: "nova-3", smart_format: "true", punctuate: "true" });
    for (const k of KEYTERMS) q.append("keyterm", k);
    const listen = (contentType: string) => fetch(`https://api.deepgram.com/v1/listen?${q}`, {
      method: "POST",
      headers: { Authorization: `Token ${key}`, "Content-Type": contentType },
      body: bytes,
    });

    let r = await listen(type || "application/octet-stream");

    // Phones send voice notes in containers the declared type does not always describe in a way
    // Deepgram accepts -- audio/amr is what has actually been arriving here. One retry letting
    // it sniff the bytes costs a second and rescues the memo, where the alternative is telling a
    // mechanic their job description could not be read.
    if (!r.ok && type) {
      const why = (await r.text()).slice(0, 300);
      console.error("Deepgram rejected the declared type, retrying unlabelled", type, r.status, why);
      r = await listen("application/octet-stream");
    }

    if (!r.ok) { console.error("Deepgram error", r.status, (await r.text()).slice(0, 300)); return ""; }
    const out = await r.json();
    const said = String(out?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "").trim();
    if (!said) console.error("Transcribe: Deepgram returned no words", JSON.stringify(out?.metadata ?? {}).slice(0, 300));
    return said;
  } catch (e) { console.error("Transcribe failed", e); return ""; }
}

// Text a finished invoice image back to the mechanic. The image is stored privately in Supabase Storage
// and Twilio fetches it through a signed link that expires in 7 days (the link never appears in the text).
async function sendInvoice(body: Record<string, unknown>, supaUrl: string): Promise<Response> {
  const to = String(body.to ?? "").replace(/[^+\d]/g, "");
  if (!/^\+1\d{10}$/.test(to)) return json({ error: "That mechanic's phone number doesn't look right." }, 400);
  const png = String(body.png ?? "");
  // Twilio accepts up to 5MB of media, but carriers routinely degrade or silently drop an MMS over
  // roughly 600KB. A large image is therefore accepted by Twilio and then never arrives, which is
  // the worst failure shape: it looks sent. Cap it where delivery is actually reliable and tell the
  // caller to compress instead. ~1.4MB of base64 is ~1MB of image, generous for one invoice page.
  if (!png) return json({ error: "The invoice image is missing." }, 400);
  if (png.length > 1_400_000) {
    return json({ error: "That invoice image is too large to text reliably. Send a smaller or more compressed image." }, 400);
  }
  const text = String(body.text ?? "").slice(0, 600);
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const h = { apikey: service, Authorization: `Bearer ${service}` };

  // Make sure the private "invoices" bucket exists (harmless if it already does).
  await fetch(`${supaUrl}/storage/v1/bucket`, { method: "POST", headers: { ...h, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "invoices", name: "invoices", public: false }) }).catch(() => {});

  const bin = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  const path = `${String(body.invoiceId ?? "draft").replace(/[^\w-]/g, "")}/${Date.now()}.png`;
  const up = await fetch(`${supaUrl}/storage/v1/object/invoices/${path}`, { method: "POST",
    headers: { ...h, "Content-Type": "image/png", "x-upsert": "true" }, body: bin });
  if (!up.ok) { console.error("Upload failed", up.status, await up.text()); return json({ error: "Couldn't store the invoice image." }, 500); }
  const sg = await fetch(`${supaUrl}/storage/v1/object/sign/invoices/${path}`, { method: "POST",
    headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 7 * 24 * 3600 }) });
  const signed = sg.ok ? (await sg.json())?.signedURL : null;
  if (!signed) { console.error("Sign failed", sg.status); return json({ error: "Couldn't prepare the invoice image." }, 500); }
  const mediaUrl = `${supaUrl}/storage/v1${signed.startsWith("/") ? "" : "/"}${signed}`;

  const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID"), tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
  if (!sid || !tok) return json({ error: "Texting isn't set up (Twilio keys missing)." }, 500);

  // Check the shape before Twilio does. An Account SID is "AC" plus 32 hex characters; anything
  // else comes back as "Authentication Error - invalid username", which reads like a password
  // problem and sends you looking in the wrong place. The usual cause is an API Key (SK...) or a
  // Messaging Service (MG...) pasted into TWILIO_ACCOUNT_SID.
  if (!/^AC[0-9a-f]{32}$/i.test(sid)) {
    const looksLike = sid.slice(0, 2).toUpperCase();
    console.error("TWILIO_ACCOUNT_SID is not an Account SID", JSON.stringify({ length: sid.length, prefix: looksLike }));
    return json({
      error: `TWILIO_ACCOUNT_SID is not an Account SID (it starts "${looksLike}" and is ${sid.length} characters). `
        + "An Account SID starts with AC and is 34 characters. Fix it in the Edge Function secrets.",
    }, 500);
  }
  const form = new URLSearchParams({ To: to, Body: text, MediaUrl: mediaUrl,
    MessagingServiceSid: secret("TWILIO_MESSAGING_SERVICE_SID") || "MG4be66452cab58c2fb7ac51a0ca8f0c0e" });
  const tw = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, { method: "POST",
    headers: { Authorization: "Basic " + btoa(`${sid}:${tok}`), "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  const tj = await tw.json().catch(() => ({}));
  if (!tw.ok) { console.error("Twilio send failed", tw.status, JSON.stringify(tj).slice(0, 400)); return json({ error: `Texting failed: ${tj?.message ?? tw.status}` }, 502); }
  // Leave a trail of what went out. Until the invoice row carries sent_at and the Twilio SID, this
  // log is the only record of which invoices actually reached a mechanic — and the pilot is meant
  // to report time from "done" to invoice, which needs a timestamp from somewhere.
  console.log("Invoice texted", JSON.stringify({
    invoiceId: String(body.invoiceId ?? "") || null, to, twilioSid: tj.sid, twilioStatus: tj.status,
    bytes: bin.length, at: new Date().toISOString(),
  }));
  await recordOutbound(supaUrl, {
    to,
    body: text,
    kind: "invoice",
    mechanicId: String(body.mechanicId ?? "") || null,
    invoiceId: String(body.invoiceId ?? "") || null,
    twilioSid: tj.sid ? String(tj.sid) : null,
  });
  return json({ sent: true, sid: tj.sid, status: tj.status });
}

/**
 * Hand back a message's photo attachments as base64, so the queue can show them.
 *
 * Twilio media URLs require Basic auth, so a browser cannot load one directly — an <img> tag
 * gets a 401. This returns the bytes to a signed-in caller instead, which is the smallest way
 * to let the team check a part cost against the receipt without opening the database.
 *
 * Nothing is stored. The image is fetched and passed straight through, so this adds no storage
 * and leaves Twilio as the only copy.
 */
async function fetchMedia(body: Record<string, unknown>, supaUrl: string): Promise<Response> {
  const id = Number(body.messageId);
  if (!Number.isFinite(id) || id <= 0) return json({ error: "Which message?" }, 400);

  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const r = await fetch(`${supaUrl}/rest/v1/inbound_messages?select=media&id=eq.${id}&limit=1`, {
    headers: { apikey: service, Authorization: `Bearer ${service}` },
  });
  const rows = r.ok ? await r.json() : [];
  const media = rows[0]?.media ?? [];

  const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID");
  const tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");

  const images: { media_type: string; data: string }[] = [];
  const audio: { media_type: string; data: string }[] = [];
  for (const m of media) {
    const type = String(m.content_type ?? "");
    // Audio as well as photos: a mechanic's voice memo is the job description, and the person
    // checking the invoice should be able to hear it rather than trust a transcript alone.
    const isAudio = type.startsWith("audio/") || type === "video/3gpp" || type === "video/mp4";
    if (!type.startsWith("image/") && !isAudio) continue;
    // Skip, not break: a voice memo listed after the photo cap is the job description itself,
    // and stopping here would silently drop it.
    if (!isAudio && images.length >= MAX_IMAGES) continue;

    // The media link names the Twilio account it belongs to; use that account ID with our token.
    const urlSid = String(m.url ?? "").match(/Accounts\/(AC[0-9a-f]{32})/i)?.[1] ?? "";
    const useSid = urlSid || sid;
    const twAuth: Record<string, string> = useSid && tok
      ? { Authorization: "Basic " + btoa(`${useSid}:${tok}`) } : {};

    try {
      const res = await fetch(m.url, { headers: twAuth });
      if (!res.ok) { console.error("Media fetch failed", res.status, type); continue; }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > 3_700_000) continue;
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      (isAudio ? audio : images).push({ media_type: type, data: btoa(bin) });
    } catch (_) { /* skip unreadable media */ }
  }

  return json({ images, audio });
}

/**
 * Email the team about jobs that have been waiting too long.
 *
 * Every mechanic who texts is told their invoice is coming shortly. The queue shows how long each
 * job has been waiting, but only to somebody who already has it open -- so a job that arrives at
 * four o'clock on a Friday reaches nobody until somebody happens to look. This is what makes the
 * promise mean something when the app is closed.
 *
 * Each job is emailed once. `alerted_at` is stamped only after the email is accepted, so a send
 * that fails is retried on the next run instead of being silently marked as handled.
 */
async function waitingAlert(supaUrl: string): Promise<Response> {
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const headers = { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" };

  const to = (Deno.env.get("ALERT_EMAIL") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!to.length) return json({ error: "Set ALERT_EMAIL to turn on waiting alerts." }, 500);

  const key = secret("RESEND_API_KEY", "Resend API key");
  if (!key) return json({ error: "Emailing isn't set up yet (RESEND_API_KEY is missing)." }, 500);

  const minutes = Number(Deno.env.get("ALERT_AFTER_MINUTES") ?? "120") || 120;
  const cutoff = new Date(Date.now() - minutes * 60_000).toISOString();

  const q = `select=id,received_at,from_phone,body,media&status=eq.new&alerted_at=is.null`
    + `&received_at=lt.${encodeURIComponent(cutoff)}&order=received_at.asc&limit=50`;
  const r = await fetch(`${supaUrl}/rest/v1/inbound_messages?${q}`, { headers });
  if (!r.ok) {
    console.error("Waiting alert query failed", r.status, (await r.text()).slice(0, 300));
    return json({ error: "Could not read the queue." }, 500);
  }

  const rows = await r.json();
  if (!rows.length) return json({ ok: true, alerted: 0 });

  const since = (iso: string) => {
    const mins = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
    if (mins < 60) return `${mins} minutes`;
    const hours = Math.floor(mins / 60);
    return hours < 24 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
  };

  const lines = rows.map((row: Record<string, unknown>) => {
    const body = String(row.body ?? "").replace(/\s+/g, " ").trim();
    const media = Array.isArray(row.media) ? row.media.length : 0;
    const what = body ? (body.length > 90 ? body.slice(0, 90) + "..." : body)
      : (media ? `${media} attachment${media > 1 ? "s" : ""}, no text` : "(empty)");
    return `  ${row.from_phone} - waiting ${since(String(row.received_at))}\n    ${what}`;
  }).join("\n\n");

  const subject = `QuickTurn: ${rows.length} job${rows.length > 1 ? "s" : ""} waiting over ${
    minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`}`;
  const text = `${rows.length} job${rows.length > 1 ? "s have" : " has"} been waiting in the QuickTurn queue.\n\n`
    + `${lines}\n\nEach of these mechanics was told their invoice was coming shortly.\n`
    + `Open the queue: https://getquickturn.com/app\n`;

  const from = secret("INVOICE_FROM_EMAIL", "Invoice from email") || "QuickTurn <invoices@getquickturn.com>";
  const sent = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, subject, text }),
  });

  if (!sent.ok) {
    console.error("Waiting alert email failed", sent.status, (await sent.text()).slice(0, 300));
    return json({ error: "Could not send the alert." }, 502);
  }

  // Only now. Stamping before the send would mark a job as handled that nobody was told about.
  const ids = rows.map((row: Record<string, unknown>) => row.id).join(",");
  await fetch(`${supaUrl}/rest/v1/inbound_messages?id=in.(${ids})`, {
    method: "PATCH",
    headers: { ...headers, Prefer: "return=minimal" },
    body: JSON.stringify({ alerted_at: new Date().toISOString() }),
  }).catch((e) => console.error("Could not stamp alerted_at", String(e)));

  return json({ ok: true, alerted: rows.length });
}

/** Base64 of a UTF-8 string. btoa alone throws on anything outside Latin-1, and a customer
 *  name with an accent or a dash is enough to do it. */
function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Wrap the invoice image in a PDF, rather than laying one out again.
 *
 * The texted image, the printed page and this attachment are then the same document -- a second
 * renderer is a second thing that can disagree about what the customer owes. Imported lazily so
 * drafting, which runs far more often, does not pay for a PDF library it never uses.
 */
async function pngToPdf(pngBase64: string): Promise<string | null> {
  try {
    const { PDFDocument } = await import("https://esm.sh/pdf-lib@1.17.1");
    const bytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));

    const doc = await PDFDocument.create();
    const img = await doc.embedPng(bytes);

    // US Letter with a half-inch margin, the invoice scaled to fit and pinned to the top.
    const PAGE_W = 612, PAGE_H = 792, MARGIN = 36;
    const scale = Math.min((PAGE_W - MARGIN * 2) / img.width, (PAGE_H - MARGIN * 2) / img.height, 1);
    const w = img.width * scale, h = img.height * scale;

    const page = doc.addPage([PAGE_W, PAGE_H]);
    page.drawImage(img, { x: (PAGE_W - w) / 2, y: PAGE_H - MARGIN - h, width: w, height: h });
    return await doc.saveAsBase64();
  } catch (err) {
    // The CSV is the part that has to arrive; a missing PDF is worth saying so about, not
    // worth losing the email over.
    console.error("PDF build failed", String(err));
    return null;
  }
}

/**
 * Email the mechanic their QuickBooks CSV, with a PDF of the invoice alongside it.
 *
 * Why email and not text: a phone often cannot open a CSV sent as an MMS, and the A2P
 * registration forbids links, so there is nowhere to point them either. The image goes by text
 * because that is what a mechanic forwards to their customer; the CSV goes to their inbox
 * because that is where it gets used.
 */
async function emailInvoice(body: Record<string, unknown>): Promise<Response> {
  const to = String(body.to ?? "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    return json({ error: "That mechanic has no usable email address." }, 400);
  }

  const csv = String(body.csv ?? "");
  if (!csv) return json({ error: "The CSV is missing." }, 400);

  const key = secret("RESEND_API_KEY", "Resend API key");
  if (!key) return json({ error: "Emailing isn't set up yet (RESEND_API_KEY is missing)." }, 500);
  const from = secret("INVOICE_FROM_EMAIL", "Invoice from email") || "QuickTurn <invoices@getquickturn.com>";
  // Where a reply lands. The from address is a sending identity and usually has no mailbox
  // behind it, so without this a mechanic answering their invoice email reaches nobody.
  const replyTo = secret("INVOICE_REPLY_TO", "Invoice reply to");

  const number = String(body.number ?? "").replace(/[^\w-]/g, "") || "draft";
  const base = `invoice-${number}`;
  const attachments: { filename: string; content: string }[] = [
    { filename: `${base}.csv`, content: b64(csv) },
  ];

  const png = String(body.png ?? "");
  let pdfFailed = false;
  if (png) {
    const pdf = await pngToPdf(png);
    if (pdf) attachments.push({ filename: `${base}.pdf`, content: pdf });
    else pdfFailed = true;
  }

  const billTo = String(body.billTo ?? "a customer");
  const total = String(body.total ?? "");
  const subject = `Invoice ${number} — ${billTo}${total ? ` — ${total}` : ""}`;

  // What to tell them to do with the CSV, which depends entirely on one setting in THEIR
  // QuickBooks. QuickBooks refuses to import an invoice CSV at all while sales tax is switched
  // on -- its own limit, by design, and nothing about the file we send. So the old line, which
  // told everybody to "import straight into QuickBooks", was an instruction that could not work
  // for exactly the mechanics it was aimed at. They follow it, hit an error, and conclude
  // QuickTurn is broken.
  //
  // Validated to the three values rather than trusted, and anything unrecognised falls to the
  // unknown wording. Unknown has to be the cautious answer, not the optimistic one: every
  // mechanic set up before this existed has no answer recorded, and guessing "off" for them is
  // the wrong advice for the only people it matters to.
  const qb = ["on", "off"].includes(String(body.qbSalesTax ?? "")) ? String(body.qbSalesTax) : "";
  // Already created in their QuickBooks through the direct connection (functions/quickbooks).
  // Importing the CSV as well would put the same invoice in their books twice, so the email says
  // so plainly and drops the import advice.
  const synced = body.qbSynced === true;
  const csvLine = synced
    ? `  ${base}.csv — for your records only. This invoice is already in your QuickBooks, so do not import it (that would make a duplicate).`
    : qb === "off"
    ? `  ${base}.csv — import straight into QuickBooks`
    : `  ${base}.csv — the invoice as data, for QuickBooks or for whoever does your books`;
  const advice = synced ? "" : qb === "off"
    ? ""
    : qb === "on"
      ? "Your QuickBooks has sales tax switched on, and QuickBooks will not import an invoice "
        + "CSV while it is. That is a QuickBooks limit, not a problem with this file. Enter the "
        + "invoice from the attached PDF, or forward this email to whoever does your books."
      : "One thing worth knowing: QuickBooks will not import an invoice CSV if sales tax is "
        + "switched on in your account. If that is you, enter the invoice from the attached PDF "
        + "instead, or forward this email to whoever does your books.";

  const lines = [
    `Invoice ${number} for ${billTo}${total ? `, ${total}` : ""}.`,
    "",
    "Attached:",
    csvLine,
    attachments.length > 1 ? `  ${base}.pdf — a copy of the invoice` : "",
    "",
    "The invoice image was texted to you separately; that is the one to forward to your customer.",
    // Leading newline rather than a separate "" entry, because the filter below strips empties
    // and a blank line would be dropped on its way to the paragraph break it is there to make.
    advice ? `\n${advice}` : "",
  ].filter(Boolean);

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from, to: [to], subject, text: lines.join("\n"), attachments,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });

  const detail = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("Resend failed", r.status, JSON.stringify(detail).slice(0, 400));
    return json({ error: `Email failed: ${detail?.message ?? r.status}` }, 502);
  }

  // The only record of what reached a mechanic's inbox, same as the texting log beside it.
  console.log("Invoice emailed", JSON.stringify({
    invoiceId: String(body.invoiceId ?? "") || null, to, number,
    resendId: detail?.id, attachments: attachments.map((a) => a.filename),
    at: new Date().toISOString(),
  }));

  return json({ sent: true, id: detail?.id, pdfFailed });
}

// ---------------------------------------------------------------------------
// The two automation toggles (Settings > "Let QuickTurn work on its own")
// ---------------------------------------------------------------------------
//
// Both are off by default, and both are driven by the schedule in supabase/cron.sql rather than
// by anything a mechanic or the app does. The schedule asks "is there a batch of texts that has
// finished arriving and that nobody has dealt with", and this acts on exactly one batch per
// tick. One, deliberately: every batch costs an AI draft, so a bug that runs away through forty
// of them is a bill rather than a stack trace.

/**
 * How long a mechanic's texts have to stop arriving before their batch counts as finished.
 *
 * This is the opposite test to the acknowledgement in sms-inbound, which fires on the FIRST
 * text of a burst because the mechanic is owed an answer straight away. Drafting has to wait
 * for the LAST one: a mechanic describing a job sends four texts and a photo over two minutes,
 * and drafting from the first of them invoices a fraction of the job.
 *
 * Three minutes, down from four, because a mechanic who left out the PO is still sitting in the
 * truck and an answer they get after driving off is no use. Three is still longer than the
 * couple of minutes a burst takes, which is the number that actually matters -- the floor here
 * is "longer than a mechanic's pause for thought", not "as short as possible". Anyone who wants
 * it back can set AUTO_SETTLE_MINUTES without a deploy.
 */
const SETTLE_MINUTES = Number(Deno.env.get("AUTO_SETTLE_MINUTES") ?? "3") || 3;

/**
 * How many passes the automation may FAIL to finish on one batch before leaving it to a person.
 *
 * Two, and only failures count. A draft that errored, a render that would not draw, a profile
 * with gaps -- each spends one, and running out means the job belongs to a person now.
 *
 * Asks are counted separately, by MAX_AUTO_ASKS. Sharing one number looked tidy and was wrong:
 * one failed draft plus one successful ask capped the batch, so when the mechanic answered the
 * question we had just texted them, the automation had already stopped listening.
 */
const MAX_AUTO_TRIES = 2;

/**
 * How many questions the automation may text about one batch.
 *
 * Two: asked once, then asked once more if the reply still leaves something out. A third ask is
 * a conversation the robot is not winning, and a mechanic texted three times by a machine stops
 * reading any of them.
 */
const MAX_AUTO_ASKS = 2;

type AutoRun = {
  ids: number[];
  to: string;
  tries: number;
  asks: number;
  autoAsk: boolean;
  autoPilot: boolean;
  mechanicId: string;
  profile: Record<string, unknown>;
};

const svcHeaders = (): Record<string, string> => {
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" };
};

/**
 * Anything a carrier would read as a link.
 *
 * Covers a bare domain as well as http:// and www., because "see acme.com/inv" is the shape
 * somebody actually types.
 */
const LOOKS_LIKE_A_LINK =
  /https?:\/\/|www\.|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|co|us|biz|info|app|dev|link|me)\b/i;

/**
 * Text a mechanic what their job is still missing, because a person pressed the button.
 *
 * Same rules and same wording as the automation: the only difference is who decided to send it,
 * so the two can never ask for different things in different words.
 *
 * The job is posted rather than the finished text. Letting the screen compose its own message
 * would put the wording in two places, and the automated one would drift unnoticed.
 *
 * Stamping asked_at on the job's own texts is the part that matters afterwards -- it is what
 * lets the mechanic's reply be recognised as an answer to this invoice rather than a new job,
 * and it is the same column sms-inbound reads to stop crying "new job" over a one-word reply.
 */
async function askForMissing(body: Record<string, unknown>, supaUrl: string): Promise<Response> {
  const to = String(body.to ?? "").replace(/[^+\d]/g, "");
  if (!/^\+1\d{10}$/.test(to)) {
    return json({ error: "That mechanic's phone number doesn't look right." }, 400);
  }

  const job = (body.job ?? {}) as Record<string, unknown>;
  const missing = missingFields(job);

  // A typed message wins over the generated one. The review screen prefills its box with the
  // generated text, so in the ordinary case these are the same string; the override is what lets
  // an admin reword an awkward ask, or send a mechanic something else entirely through the
  // QuickTurn number without leaving the job they are looking at.
  const typed = String(body.text ?? "").trim();
  const text = (typed || askText(missing, job)).slice(0, 600);
  if (!text) {
    // Either nothing is missing, or the only thing missing is a price our own parser stranded in
    // the description. Neither is something to text a mechanic about.
    return json({ error: "There is nothing here a mechanic could answer by text." }, 400);
  }

  // A2P registration says no links, and a typed message is the one place one could get in.
  // Checked here rather than on the screen: the screen is not the only possible caller, and a
  // rejected registration costs far more than a rejected button press.
  if (LOOKS_LIKE_A_LINK.test(text)) {
    return json({
      error: "QuickTurn's texting registration does not allow links. Say it in plain words instead.",
    }, 400);
  }

  const err = await sendText(to, text);
  if (err) return json({ error: err }, 502);
  await recordOutbound(supaUrl, {
    to, body: text, kind: "ask", mechanicId: String(body.mechanicId ?? "") || null,
  });

  const ids = Array.isArray(body.messageIds)
    ? body.messageIds.slice(0, 30).map(Number).filter(Boolean)
    : [];
  if (ids.length) {
    const r = await fetch(`${supaUrl}/rest/v1/inbound_messages?id=in.(${ids.join(",")})`, {
      method: "PATCH",
      headers: svcHeaders(),
      body: JSON.stringify({ asked_at: new Date().toISOString() }),
    });
    // Logged, not failed. The text has already gone; telling the caller it did not would get the
    // mechanic asked twice, which is worse than the reply needing to be joined up by hand.
    if (!r.ok) console.error("Asked the mechanic but could not stamp asked_at", r.status);
  }

  console.log("Asked a mechanic for missing fields", JSON.stringify({ to, asked: askable(missing) }));
  return json({ ok: true, text, asked: askable(missing) });
}

/**
 * Transcribe voice memos that are still sitting in the queue, before anyone drafts them.
 *
 * Transcription used to happen during drafting and nowhere else, which meant a voice memo
 * waiting in the queue showed no words at all -- and that is precisely when the words are worth
 * most. Whoever is working the queue has to decide whose job this is, whether it is a job at
 * all, and whether it is urgent, and with no transcript the only way to find out was to draft
 * it: a paid AI call, and an invoice created for something that might be "running late today".
 *
 * Separate from drafting rather than folded into it, and driven by the app rather than by the
 * inbound webhook, for one reason each. Twilio gives its webhook about fifteen seconds and a
 * long memo can eat that, so transcribing there would risk the acknowledgement the mechanic is
 * waiting on. And doing it on demand means a memo nobody ever looks at is never paid for.
 *
 * Idempotent on purpose: anything that already has a transcript is skipped without a call, so
 * a queue that refreshes every minute cannot re-bill the same recording.
 */
async function transcribeWaiting(body: Record<string, unknown>, supaUrl: string): Promise<Response> {
  const ids = Array.isArray(body.messageIds)
    ? body.messageIds.slice(0, 5).map(Number).filter(Boolean)
    : [];
  if (!ids.length) return json({ ok: true, transcribed: [] });

  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const h = { apikey: service, Authorization: `Bearer ${service}` };
  const r = await fetch(
    `${supaUrl}/rest/v1/inbound_messages?select=id,media,transcript&id=in.(${ids.join(",")})`,
    { headers: h },
  );
  if (!r.ok) {
    console.error("Transcribe: could not read the messages", r.status);
    return json({ error: "Could not read those texts." }, 500);
  }
  const rows = await r.json().catch(() => []);
  const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID");
  const tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");

  const done: { id: number; transcript: string }[] = [];
  for (const row of (Array.isArray(rows) ? rows : [])) {
    // Already done. The guard that stops a polling queue paying twice for one recording.
    if (String(row.transcript ?? "").trim()) continue;

    const said: string[] = [];
    for (const m of (row.media ?? [])) {
      const type = String(m.content_type ?? "");
      if (!(type.startsWith("audio/") || type === "video/3gpp" || type === "video/mp4")) continue;
      // The media link names the Twilio account it belongs to; use that with our auth token.
      const urlSid = String(m.url ?? "").match(/Accounts\/(AC[0-9a-f]{32})/i)?.[1] ?? "";
      const useSid = urlSid || sid;
      const twAuth: Record<string, string> = useSid && tok
        ? { Authorization: "Basic " + btoa(`${useSid}:${tok}`) }
        : {};
      const words = await transcribe(m.url, type, twAuth);
      if (words) said.push(words);
    }
    if (!said.length) continue;

    const text = said.join("\n");
    const w = await fetch(`${supaUrl}/rest/v1/inbound_messages?id=eq.${Number(row.id)}`, {
      method: "PATCH",
      headers: { ...h, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ transcript: text }),
    }).catch((e) => { console.error("Could not save transcript", String(e)); return null; });
    // Handed back either way: the words are good even when saving them was not, and the screen
    // can show them now rather than leaving the memo looking silent until the next attempt.
    if (!w?.ok) console.error("Could not save transcript", w?.status);
    done.push({ id: Number(row.id), transcript: text });
  }

  if (done.length) console.log("Transcribed waiting memos", JSON.stringify(done.map((d) => d.id)));
  return json({ ok: true, transcribed: done });
}

/**
 * The Friday text: what a mechanic invoiced this week.
 *
 * A mechanic finishing a week has no idea what they billed unless they go and add it up, and
 * nothing else in their day tells them. This is the one message QuickTurn sends that is not
 * asking them for something.
 *
 * Silent for anyone who invoiced nothing. A cheerful "0 jobs, $0.00" on a bad week is worse
 * than saying nothing at all, and a mechanic who gets a text that does not apply to them
 * starts ignoring the ones that do.
 *
 * The week is measured on invoices marked Sent, by `updated_at`, because there is no sent_at
 * column yet. That is an approximation in one direction only: an older invoice edited this
 * week would be counted. Rare, and it overstates a good week rather than inventing one out of
 * nothing -- but it is why this says "invoiced" rather than quoting a figure as takings.
 */
async function weeklyRecap(supaUrl: string): Promise<Response> {
  const h = svcHeaders();
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

  const [mr, ir, or_] = await Promise.all([
    fetch(`${supaUrl}/rest/v1/mechanics?select=id,data,sms_phone`, { headers: h }),
    fetch(
      `${supaUrl}/rest/v1/invoices?select=mechanic_id,total&status=eq.Sent`
        + `&updated_at=gte.${encodeURIComponent(since)}`,
      { headers: h },
    ),
    // Already sent this week? pg_cron retries and a hand-run both happen, and nothing is worse
    // for this particular message than arriving twice.
    fetch(
      `${supaUrl}/rest/v1/outbound_messages?select=mechanic_id&kind=eq.weekly`
        + `&sent_at=gte.${encodeURIComponent(new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString())}`,
      { headers: h },
    ),
  ]);
  if (!mr.ok || !ir.ok) {
    console.error("Weekly recap: could not read the week", mr.status, ir.status);
    return json({ error: "Could not read this week." }, 500);
  }

  const mechanics = await mr.json().catch(() => []);
  const invoices = await ir.json().catch(() => []);
  const already = new Set(
    (or_.ok ? await or_.json().catch(() => []) : [])
      .map((r: Record<string, unknown>) => String(r.mechanic_id ?? "")),
  );

  const week = new Map<string, { jobs: number; total: number }>();
  for (const inv of (Array.isArray(invoices) ? invoices : [])) {
    const id = String(inv.mechanic_id ?? "");
    if (!id) continue;
    const at = week.get(id) ?? { jobs: 0, total: 0 };
    at.jobs += 1;
    at.total += Number(inv.total ?? 0) || 0;
    week.set(id, at);
  }

  // Hand-rolled rather than Intl, which can hand back a non-breaking space or a different
  // minus depending on locale -- either one drops this text out of GSM-7 and doubles its cost.
  const usd = (n: number) => "$" + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  const sent: string[] = [];
  for (const m of (Array.isArray(mechanics) ? mechanics : [])) {
    const id = String(m.id ?? "");
    const got = week.get(id);
    if (!got || !got.jobs) continue;             // Nothing invoiced: stay quiet.
    if (already.has(id)) continue;               // Already had it this week.
    if (m.data?.archived) continue;

    const to = String(m.sms_phone ?? "");
    if (!/^\+1\d{10}$/.test(to)) continue;

    const text = `QuickTurn: this week you invoiced ${got.jobs} `
      + `${got.jobs === 1 ? "job" : "jobs"} for ${usd(got.total)}. Nice work!`;

    const err = await sendText(to, text);
    if (err) { console.error("Weekly recap could not text", id, err); continue; }
    await recordOutbound(supaUrl, { to, body: text, kind: "weekly", mechanicId: id });
    sent.push(id);
  }

  console.log("Weekly recap", JSON.stringify({ sent: sent.length, mechanics: sent }));
  return json({ ok: true, sent });
}

/** Send a plain text message. Returns null when it went, or the reason it did not. */
async function sendText(to: string, text: string): Promise<string | null> {
  const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID");
  const tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
  if (!sid || !tok) return "Twilio keys are missing";
  const form = new URLSearchParams({
    To: to,
    Body: text,
    MessagingServiceSid: secret("TWILIO_MESSAGING_SERVICE_SID") || "MG4be66452cab58c2fb7ac51a0ca8f0c0e",
  });
  const tw = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${sid}:${tok}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!tw.ok) return `Twilio ${tw.status}: ${(await tw.text()).slice(0, 200)}`;
  return null;
}

/**
 * Keep a copy of a text QuickTurn sent, so the conversation has both sides in it.
 *
 * Called after the send, never before: a row saying we texted a mechanic when Twilio refused
 * would send whoever reads the thread looking for a reply to a question nobody got.
 *
 * Never allowed to throw, and never allowed to fail the caller. The text has already arrived on
 * the mechanic's phone by this point -- returning an error because the copy did not save would
 * get them texted a second time, which is the exact harm the record exists to prevent.
 */
async function recordOutbound(supaUrl: string, row: {
  to: string;
  body: string;
  kind: "ask" | "invoice" | "ack" | "welcome" | "weekly";
  mechanicId?: string | null;
  invoiceId?: string | null;
  twilioSid?: string | null;
}): Promise<void> {
  try {
    const r = await fetch(`${supaUrl}/rest/v1/outbound_messages`, {
      method: "POST",
      headers: { ...svcHeaders(), Prefer: "return=minimal" },
      body: JSON.stringify([{
        to_phone: row.to,
        mechanic_id: row.mechanicId || null,
        body: row.body.slice(0, 1600),
        kind: row.kind,
        invoice_id: row.invoiceId || null,
        twilio_sid: row.twilioSid || null,
      }]),
    });
    // The usual cause is supabase/schema.sql not having been run since this shipped.
    if (!r.ok) console.error("Could not record the sent text", r.status, (await r.text()).slice(0, 200));
  } catch (e) {
    console.error("Could not record the sent text", String(e));
  }
}

/**
 * Write down that the automation acted, so the next tick leaves this batch alone.
 *
 * The counters are set rather than incremented because PostgREST cannot express "+1". The counts
 * came from the candidate query moments ago, and writing the same value to every message in the
 * batch is what keeps the batch's max meaningful once a reply -- which arrives with both counters
 * at 0 -- joins it.
 *
 * Which counter moves depends on what happened, and that is the whole point of having two. A
 * failure spends a try. A question spends an ask and HANDS THE TRY BACK, because the run claims
 * a try up front to survive a crash mid-draft -- and once the question is in the mechanic's
 * hands, the run did not crash. Setting rather than incrementing is what makes giving it back
 * possible at all.
 *
 * Never allowed to throw. Failing to record the work would be worse than the work failing: the
 * next tick would ask the mechanic the same question again.
 */
async function markAuto(
  supaUrl: string,
  run: { ids: number[]; tries: number; asks: number },
  note: string,
  asked = false,
): Promise<void> {
  const { ids, tries, asks } = run;
  if (!ids.length) return;
  const patch: Record<string, unknown> = {
    auto_at: new Date().toISOString(),
    auto_note: note.slice(0, 300),
    auto_tries: asked ? tries : tries + 1,
  };
  // Only when a question actually went out. sms-inbound uses this to tell a mechanic's reply
  // apart from a new job, and marking it on a batch we merely looked at would make every later
  // job from that mechanic look like a reply.
  if (asked) {
    patch.asked_at = new Date().toISOString();
    patch.ask_tries = asks + 1;
  }

  await fetch(`${supaUrl}/rest/v1/inbound_messages?id=in.(${ids.join(",")})`, {
    method: "PATCH",
    headers: { ...svcHeaders(), Prefer: "return=minimal" },
    body: JSON.stringify(patch),
  }).catch((e) => console.error("Could not record what the automation did", String(e)));
}

/**
 * The one batch to work on this tick, or null when there is nothing to do.
 *
 * Settings are read first so that both toggles being off costs one cheap query and no AI.
 */
async function pickAutoBatch(supaUrl: string): Promise<AutoRun | null> {
  const h = svcHeaders();

  const s = await fetch(`${supaUrl}/rest/v1/app_settings?select=data&id=eq.app&limit=1`, { headers: h });
  if (!s.ok) { console.error("Auto: could not read settings", s.status); return null; }
  const rows0 = await s.json().catch(() => []);
  const data = (Array.isArray(rows0) ? rows0[0]?.data : null) ?? {};
  const autoAsk = !!data.autoAskMissing;
  const autoPilot = !!data.autoPilot;
  if (!autoAsk && !autoPilot) return null;

  const c = await fetch(`${supaUrl}/rest/v1/rpc/auto_job_candidates`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({
      settle_minutes: SETTLE_MINUTES,
      max_tries: MAX_AUTO_TRIES,
      max_asks: MAX_AUTO_ASKS,
    }),
  });
  if (!c.ok) {
    // The usual cause is supabase/schema.sql not having been run since this shipped.
    console.error("Auto: candidate query failed", c.status, (await c.text()).slice(0, 300));
    return null;
  }
  const cands = await c.json().catch(() => []);
  const first = Array.isArray(cands) ? cands[0] : null;
  if (!first?.mechanic_id) return null;

  const mechanicId = String(first.mechanic_id);
  // Newest thirty, then put back in arrival order.
  //
  // This used to ask for the oldest thirty, which is the wrong end. A mechanic with more than
  // thirty texts waiting -- easily reached once a few "not a job" texts are left sitting in the
  // queue -- would have the newest ones dropped, and the newest ones are the job they are
  // describing right now. The reversal matters too: the prompt reads in arrival order, and the
  // reply goes to whoever texted last.
  const q = `select=id,from_phone,received_at&status=eq.new&mechanic_id=eq.${encodeURIComponent(mechanicId)}`
    + `&order=received_at.desc&limit=30`;
  const m = await fetch(`${supaUrl}/rest/v1/inbound_messages?${q}`, { headers: h });
  if (!m.ok) { console.error("Auto: could not read the batch", m.status); return null; }
  const newestFirst = await m.json().catch(() => []);
  if (!Array.isArray(newestFirst) || !newestFirst.length) return null;
  const msgs = newestFirst.slice().reverse();

  // Reply to the number that texted, not to the number on the profile: a mechanic texting from
  // a helper's phone should get the answer on the phone in their hand.
  const to = String(msgs[msgs.length - 1]?.from_phone ?? "").replace(/[^+\d]/g, "");
  if (!/^\+1\d{10}$/.test(to)) {
    console.error("Auto: no usable reply number for", mechanicId);
    return null;
  }

  const p = await fetch(
    `${supaUrl}/rest/v1/mechanics?select=data&id=eq.${encodeURIComponent(mechanicId)}&limit=1`,
    { headers: h },
  );
  const pr = p.ok ? await p.json().catch(() => []) : [];
  const profile = (Array.isArray(pr) ? pr[0]?.data : null) ?? {};

  return {
    ids: msgs.map((r: Record<string, unknown>) => Number(r.id)).filter(Boolean),
    to,
    tries: Number(first.tries ?? 0),
    // Absent on an old RPC that has not been replaced yet, which reads as 0 and simply means
    // no ask has been counted -- the ask cap then rests on max_tries alone, as it used to.
    asks: Number(first.asks ?? 0),
    autoAsk,
    autoPilot,
    mechanicId,
    profile,
  };
}

/**
 * A second opinion on the draft before it goes out with nobody having read it.
 *
 * This is the step that makes autopilot defensible at all. The draft is produced by a model
 * reading texts and photos, and the failure that matters is not a crash -- it is a number that
 * looks reasonable and is wrong. So the same notes and the resulting figures go back with one
 * question: does every charge here trace to something the mechanic actually said?
 *
 * Fails closed. Anything other than a clear pass leaves the job for a person, because the cost
 * of holding an invoice back is a delay and the cost of sending a wrong one is a mechanic's
 * customer relationship.
 */
async function verifyDraft(
  notes: string,
  draft: Record<string, unknown>,
  apiKey: string,
): Promise<{ ok: boolean; problems: string[] }> {
  const tools = [{
    name: "verdict",
    description: "Say whether the drafted invoice is supported by the job notes.",
    input_schema: {
      type: "object",
      properties: {
        ok: { type: "boolean", description: "True only when every charge traces to the notes and no charge the notes describe is missing." },
        problems: {
          type: "array",
          description: "What is wrong, in plain words, one per entry. Empty when ok is true.",
          items: { type: "string" },
        },
      },
      required: ["ok", "problems"],
      additionalProperties: false,
    },
    strict: true,
  }];

  const body = {
    model: MODEL,
    max_tokens: 4000,
    thinking: { type: "adaptive" },
    system: "You are checking an invoice draft before it is sent to a customer with nobody "
      + "reviewing it. You are not drafting and not improving it. Answer one question: is every "
      + "charge supported by the job notes, and is anything the notes clearly describe missing "
      + "from it?\n\n"
      + "Set ok false for: a part, hour or fee that the notes do not mention; a quantity or cost "
      + "that contradicts the notes; a customer name that is not in the notes; work described in "
      + "the notes that is charged for nowhere. Set ok true when the draft is a faithful reading "
      + "of the notes.\n\n"
      + "Do not set ok false because something is merely unstated -- a job with no PO mentioned "
      + "is not a problem here, it has already been checked for separately. Judge only whether "
      + "the draft matches the notes.",
    tools,
    tool_choice: { type: "tool", name: "verdict" },
    messages: [{
      role: "user",
      content: `Job notes the mechanic sent:\n"""\n${notes.slice(0, 20000)}\n"""\n\n`
        + `Drafted invoice:\n"""\n${JSON.stringify(draft, null, 1).slice(0, 20000)}\n"""`,
    }],
  };

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      console.error("Verify call failed", r.status, (await r.text()).slice(0, 300));
      return { ok: false, problems: ["the check on this draft could not be run"] };
    }
    const out = await r.json();
    const blocks = (out?.content ?? []) as { type: string; input?: Record<string, unknown> }[];
    const v = blocks.find((b) => b.type === "tool_use")?.input;
    if (!v || typeof v.ok !== "boolean") {
      return { ok: false, problems: ["the check on this draft came back unreadable"] };
    }
    const problems = Array.isArray(v.problems) ? v.problems.map((x) => String(x)) : [];
    return { ok: v.ok === true && problems.length === 0, problems };
  } catch (e) {
    console.error("Verify threw", String(e));
    return { ok: false, problems: ["the check on this draft could not be run"] };
  }
}

/**
 * Autopilot's last mile: build the invoice, check it, render it, text it, file it.
 *
 * `core.js` and the renderer are reached with a dynamic import rather than a static one at the
 * top of this file, and that is a deliberate blast-radius decision. render-png.ts imports
 * `app/js/core.js`, which is the only import in the repo that walks up out of `supabase/`, and
 * `functions deploy --use-api` bundles an uploaded file set -- so whether that path survives a
 * deploy is unproven. A static import that failed to resolve would stop this whole function
 * from starting, which would break drafting for everybody over a feature that is off by
 * default. Imported here, the same failure disables autopilot and nothing else.
 */
/**
 * Spell the customer the way the mechanic's QuickBooks does, before Autopilot sends.
 *
 * functions/quickbooks keeps a copy of each connected mechanic's customer list in qbo_customers
 * (and deletes it on disconnect, so an empty list just means "not connected"). The review
 * screen does the same matching with an Undo button; Autopilot has no screen, so it only
 * switches the name when one customer is clearly meant, and leaves the job for a person when
 * the name is close to several customers rather than guess. Anything that goes wrong here
 * (table missing, matcher not loadable) sends the invoice exactly as before.
 */
async function qbCustomerName(
  mechanicId: string,
  job: Record<string, unknown>,
  supaUrl: string,
): Promise<{ hold?: string; fixed?: string }> {
  const name = String(job.billTo ?? "").trim();
  if (!name) return {};
  let rows: Array<Record<string, unknown>> = [];
  try {
    const r = await fetch(
      `${supaUrl}/rest/v1/qbo_customers?mechanic_id=eq.${encodeURIComponent(mechanicId)}`
        + "&select=display_name,bill_address&limit=10000",
      { headers: svcHeaders() },
    );
    if (!r.ok) return {};
    rows = await r.json();
  } catch (_) {
    return {};
  }
  if (!Array.isArray(rows) || !rows.length) return {};
  let names: Record<string, Function>;
  try {
    names = await import("../../../app/js/names.js") as unknown as Record<string, Function>;
  } catch (e) {
    console.error("Autopilot could not load the customer-name matcher", String(e));
    return {};
  }
  const list = rows.map((r) => ({ name: String(r.display_name ?? ""), address: String(r.bill_address ?? "") }));
  const m = names.matchCustomer(name, list) as {
    kind: string; customer?: { name: string; address: string }; options: Array<{ name: string }>;
  };
  if ((m.kind === "exact" || m.kind === "close") && m.customer) {
    job.billTo = m.customer.name;
    if (!String(job.billAddress ?? "").trim() && m.customer.address) job.billAddress = m.customer.address;
    return m.kind === "close" && m.customer.name !== name ? { fixed: `"${name}" spelled "${m.customer.name}"` } : {};
  }
  if (m.kind === "suggest") {
    const maybe = m.options.map((o) => `"${o.name}"`).join(" or ");
    return { hold: `Customer "${name}" isn't spelled like any QuickBooks customer (maybe ${maybe}); needs a person` };
  }
  return {};
}

async function autoSend(
  run: AutoRun,
  draft: Record<string, unknown>,
  notes: string,
  sentOn: string,
  supaUrl: string,
): Promise<Response> {
  const apiKey = secret("ANTHROPIC_API_KEY", "Anthropic API Key");
  if (!apiKey) return json({ error: "ANTHROPIC_API_KEY is missing." }, 500);

  const check = await verifyDraft(notes, draft, apiKey);
  if (!check.ok) {
    const why = check.problems.slice(0, 4).join("; ") || "the check did not pass";
    console.log("Autopilot held an invoice back", JSON.stringify({ mechanicId: run.mechanicId, why }));
    await markAuto(supaUrl, run, `Autopilot held this back: ${why}`);
    return json({ ok: true, did: "held back", problems: check.problems });
  }

  let core: Record<string, Function>;
  let renderer: Record<string, Function>;
  try {
    core = await import("../../../app/js/core.js") as unknown as Record<string, Function>;
    renderer = await import("../_shared/render-png.ts") as unknown as Record<string, Function>;
  } catch (e) {
    console.error("Autopilot cannot render on this deploy", String(e));
    await markAuto(supaUrl, run, "Autopilot could not render the invoice; needs a person");
    return json({ ok: false, error: "The invoice renderer is not available in this deploy." }, 500);
  }

  const profile = run.profile;

  // applyDraft returns { job, questions }, not the job. Taking its return value directly gave
  // calc() an object with no invoice fields on it at all, which does not throw -- it totals to
  // zero. Autopilot would have texted the mechanic's customer a $0.00 invoice.
  const applied = core.applyDraft(core.blankJob(sentOn), draft) as { job: Record<string, unknown> };
  const job = applied.job;

  // Their QuickBooks spelling of the customer (see qbCustomerName).
  const named = await qbCustomerName(run.mechanicId, job, supaUrl);
  if (named.hold) {
    console.log("Autopilot held an invoice over the customer name", JSON.stringify({ mechanicId: run.mechanicId }));
    await markAuto(supaUrl, run, named.hold);
    return json({ ok: true, did: "left for a person", why: "customer name" });
  }
  const totals = core.calc(profile, job) as { total: number };

  // The same check the review screen makes before it will let anyone send.
  //
  // Autopilot skipped it, which meant it could text a customer an invoice headed "New mechanic"
  // with no phone number, no email and a labor rate of zero. The app refuses to send that and
  // says why; autopilot has no screen to say it on, so it has to refuse too.
  const gaps = (core.missingBusiness(profile) ?? []) as string[];
  if (gaps.length) {
    console.log("Autopilot held back an invoice from an unfinished profile", JSON.stringify({
      mechanicId: run.mechanicId, gaps,
    }));
    await markAuto(supaUrl, run, `The mechanic's profile still needs: ${gaps.join(", ")}`);
    return json({ ok: false, did: "profile incomplete", gaps }, 500);
  }

  // An archived mechanic is one the team has put away. Nothing should be going out in their
  // name, least of all unattended.
  if (profile.archived) {
    await markAuto(supaUrl, run, "That mechanic is archived; needs a person");
    return json({ ok: false, did: "archived" }, 500);
  }

  // A zero total is never a job worth sending unasked. Whatever produced it -- a draft that
  // mapped onto nothing, a profile with no rates -- a person should look at it.
  if (!(totals.total > 0)) {
    console.error("Autopilot refused a zero-total invoice", JSON.stringify({ mechanicId: run.mechanicId }));
    await markAuto(supaUrl, run, "Autopilot got a $0.00 total; needs a person");
    return json({ ok: false, did: "zero total" }, 500);
  }

  // Ask Postgres for the number, the same way the app does, and for the same reason: two
  // invoices carrying one number is a problem that has to be untangled by hand afterwards.
  const id = `auto-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let number = Number((profile as Record<string, unknown>).nextNumber ?? 1001) || 1001;
  const rn = await fetch(`${supaUrl}/rest/v1/rpc/next_invoice_number`, {
    method: "POST",
    headers: svcHeaders(),
    body: JSON.stringify({ mech: run.mechanicId, inv_id: id, keep: number }),
  });
  if (rn.ok) {
    const got = Number(await rn.json().catch(() => null));
    if (got) number = got;
  } else {
    console.error("Autopilot could not reserve an invoice number", rn.status);
    await markAuto(supaUrl, run, "Autopilot could not reserve an invoice number");
    return json({ ok: false, error: "Could not reserve an invoice number." }, 500);
  }

  const invoice = { id, number, profileId: run.mechanicId, status: "Sent", total: totals.total, job };

  let png: string;
  try {
    png = await renderer.renderInvoicePng(profile, invoice) as string;
  } catch (e) {
    console.error("Autopilot render failed", String(e));
    await markAuto(supaUrl, run, "Autopilot could not draw the invoice; needs a person");
    return json({ ok: false, error: "Could not draw the invoice." }, 500);
  }

  // The invoice row has to exist before the texts can point at it: inbound_messages.invoice_id
  // is a foreign key to invoices(id), so attaching them first is rejected outright.
  const ins = await fetch(`${supaUrl}/rest/v1/invoices`, {
    method: "POST",
    headers: { ...svcHeaders(), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{
      id, mechanic_id: run.mechanicId, number, status: "Sent",
      total: Math.round(totals.total * 100) / 100, data: job,
      updated_at: new Date().toISOString(),
    }]),
  });
  if (!ins.ok) {
    console.error("Autopilot could not save the invoice", ins.status, (await ins.text()).slice(0, 300));
    await markAuto(supaUrl, run, "Autopilot could not save the invoice");
    return json({ ok: false, error: "Could not save the invoice." }, 500);
  }

  // The same wording the app texts, from the same function, so autopilot cannot drift into
  // sending something different -- including back outside GSM-7, which is where it started.
  const text = core.invoiceSmsText(profile, invoice) as string;
  const sent = await sendInvoice({ to: run.to, png, text, invoiceId: id }, supaUrl);
  if (!sent.ok) {
    const detail = await sent.text().catch(() => "");
    console.error("Autopilot could not text the invoice", detail.slice(0, 300));
    await markAuto(supaUrl, run, "Autopilot drew the invoice but could not text it");
    return json({ ok: false, error: "Could not text the invoice." }, 502);
  }

  // Only now are the texts spent. Doing this earlier would hide the job from the queue while it
  // might still need a person, which is the one failure nobody would notice.
  await fetch(`${supaUrl}/rest/v1/inbound_messages?id=in.(${run.ids.join(",")})`, {
    method: "PATCH",
    headers: { ...svcHeaders(), Prefer: "return=minimal" },
    body: JSON.stringify({
      status: "used",
      invoice_id: id,
      auto_at: new Date().toISOString(),
      auto_tries: run.tries + 1,
      auto_note: `Autopilot sent invoice #${number}${named.fixed ? ` (${named.fixed} to match QuickBooks)` : ""}`,
    }),
  }).catch((e) => console.error("Autopilot could not attach the texts", String(e)));

  // The CSV is the mechanic's own books and is emailed, never texted: A2P forbids links and a
  // phone cannot do much with a CSV anyway. Deliberately last and deliberately not fatal -- the
  // invoice already reached the mechanic, and a failure here must not undo that.
  try {
    // csvFor takes the invoice list and a lookup for whose rates to use, the same way the app
    // calls it -- so autopilot's CSV is byte-for-byte the one a person would have sent.
    const csv = core.csvFor([invoice], () => profile) as string;
    const mail = await emailInvoice({
      to: String(profile.email ?? ""),
      csv,
      png,
      number: String(number),
      billTo: String(job.billTo ?? ""),
      qbSalesTax: String(profile.qbSalesTax ?? ""),
      // `money`, not toFixed: the app sends "$531.53" and this goes into the same email body.
      total: core.money(totals.total) as string,
      invoiceId: id,
    });
    if (!mail.ok) console.error("Autopilot could not email the CSV", (await mail.text()).slice(0, 300));
  } catch (e) {
    console.error("Autopilot could not email the CSV", String(e));
  }

  console.log("Autopilot sent an invoice", JSON.stringify({
    mechanicId: run.mechanicId, invoiceId: id, number, total: totals.total, to: run.to,
  }));
  return json({ ok: true, did: "sent", number, total: totals.total });
}

/**
 * What to do with a finished draft when the schedule, not a person, asked for it.
 *
 * The draft is checked straight off the model's answer rather than after being mapped onto a
 * job, because the fields the rules read -- billTo, work, laborHours, parts, extras, po -- are
 * exactly the fields the schema makes the model return. That keeps the whole auto-ask path free
 * of any dependency on `core.js`, so it works regardless of how the renderer's import resolves.
 */
/**
 * The notes the drafting path leaves behind when an attachment defeated it.
 *
 * Matched as text rather than tracked as a flag because these notes are written into the same
 * prompt the AI reads, so the wording is already load-bearing and already in one place. Each
 * phrase is the literal one pushed in the message-reading step above.
 */
const UNREADABLE_ATTACHMENT =
  /couldn't be transcribed|can't be read automatically|can't read that format|too large to read/;

async function finishAuto(
  run: AutoRun,
  draft: Record<string, unknown>,
  notes: string,
  sentOn: string,
  supaUrl: string,
): Promise<Response> {
  // Fill the date in before checking, the way the app does.
  //
  // `blankJob` falls back to the day the texts arrived, so a draft with no date still becomes a
  // dated invoice and the review screen never asks about it. Checking the raw draft instead
  // would have texted mechanics "What day you did it" on every job where the model did not
  // state one -- a question the app considers already answered, which is exactly the pointless
  // friction this toggle is supposed to remove.
  const checked = { ...draft, date: String(draft.date ?? "").trim() || sentOn };
  const missing = missingFields(checked);

  // Something came in that we could not read -- a voice memo that would not transcribe, a HEIC
  // receipt, a photo too big. The missing field may well be sitting inside it, and texting the
  // mechanic to ask for something they already sent is the fastest way to teach them that these
  // messages are noise. A person can open the attachment; we cannot.
  if (missing.length && UNREADABLE_ATTACHMENT.test(notes)) {
    console.log("Autopilot would not ask over an unreadable attachment", JSON.stringify({
      mechanicId: run.mechanicId, missing,
    }));
    await markAuto(supaUrl, run,
      "Something attached could not be read, so the gaps may already be answered; needs a person");
    return json({ ok: true, did: "left for a person", missing, why: "unreadable attachment" });
  }

  if (missing.length) {
    const text = askText(missing, checked);
    if (!text) {
      // Everything missing is something only a person can resolve -- a price our own parser
      // left stranded in the description, say. Asking the mechanic would get the same words.
      await markAuto(supaUrl, run, `Needs a person: ${missing.join(", ")}`);
      return json({ ok: true, did: "left for a person", missing });
    }
    const err = await sendText(run.to, text);
    if (err) {
      console.error("Auto-ask could not text the mechanic", err);
      return json({ ok: false, error: err }, 502);
    }
    await recordOutbound(supaUrl, {
      to: run.to, body: text, kind: "ask", mechanicId: run.mechanicId,
    });
    const asked = askable(missing).join(", ");
    console.log("Auto-asked a mechanic", JSON.stringify({ mechanicId: run.mechanicId, to: run.to, asked }));
    await markAuto(supaUrl, run, `Asked the mechanic for: ${asked}`, true);
    return json({ ok: true, did: "asked", missing });
  }

  if (!run.autoPilot) {
    await markAuto(supaUrl, run, "Nothing missing; ready to review");
    return json({ ok: true, did: "ready to review" });
  }

  return await autoSend(run, checked, notes, sentOn, supaUrl);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  try {
    const supaUrl = Deno.env.get("SUPABASE_URL") ?? "";

    // 0) The scheduler, which has no user to sign in as.
    //
    // Checked before the body is read, so an unauthenticated caller still cannot make us parse
    // a large request. It carries its own secret rather than the service role key: both live in
    // the cron job definition inside the database, but if that definition ever leaked, this one
    // only lets somebody trigger an alert email, where the service key is the whole database.
    //
    // Fails closed. An unset CRON_SECRET makes the left side empty and no header can match it.
    const cronKey = req.headers.get("x-quickturn-cron") ?? "";
    const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
    const fromCron = !!cronSecret && cronKey === cronSecret;

    // The scheduler now has two jobs, so its body has to be read to tell them apart. Still read
    // only after the secret matched, which keeps the property the comment above describes: an
    // unauthenticated caller cannot make us parse a large request.
    let body: Record<string, unknown> = {};
    let autoRun: AutoRun | null = null;

    if (fromCron) {
      body = await req.json().catch(() => ({}));

      if (body?.action === "weekly-recap") return await weeklyRecap(supaUrl);

      // Anything that is not the new action stays the waiting alert, including a call with no
      // body at all -- that is what the schedule already installed by cron.sql sends.
      if (body?.action !== "auto-process") return await waitingAlert(supaUrl);

      autoRun = await pickAutoBatch(supaUrl);
      if (!autoRun) return json({ ok: true, did: "nothing to do" });

      // Claim the batch before drafting it, not after.
      //
      // The drafting path below has half a dozen early returns -- no readable notes, a voice
      // memo that would not transcribe, a missing key, an Anthropic error. Every one of them
      // would hand this batch back untouched, and the next tick would pick the same one up and
      // pay for the same failure again, every few minutes, forever. Claiming it first means a
      // transient failure costs one of the two tries instead of an unbounded number.
      //
      // `markAuto` writes tries + 1 rather than incrementing, so the calls further down that
      // pass the same `tries` land on the same number. Claiming is idempotent, not cumulative.
      await markAuto(supaUrl, autoRun, "QuickTurn is working on this job");

      // Hand the batch to the ordinary drafting path below by pretending to be the request the
      // app makes. Everything from here is the same code that drafts for a person, which is the
      // point: autopilot must not be drafting by different rules than the team reviews.
      body = { ...body, messageIds: autoRun.ids };
    } else {
      // 1) Who is calling? Only signed-in users on the allow list.
      const auth = req.headers.get("Authorization") ?? "";
      const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
      const who = await fetch(`${supaUrl}/auth/v1/user`, { headers: { Authorization: auth, apikey: anon } });
      if (!who.ok) return json({ error: "Please sign in again." }, 401);
      const user = await who.json();
      const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "")
        .toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
      if (!allowed.includes(String(user?.email ?? "").toLowerCase())) {
        return json({ error: "This account isn't allowed to use QuickTurn AI." }, 403);
      }

      // 2) Read and check the request.
      body = await req.json().catch(() => ({}));
      if (body?.action === "send") return await sendInvoice(body, supaUrl);
      if (body?.action === "media") return await fetchMedia(body, supaUrl);
      if (body?.action === "email") return await emailInvoice(body);
      if (body?.action === "ask-missing") return await askForMissing(body, supaUrl);
      if (body?.action === "transcribe") return await transcribeWaiting(body, supaUrl);
    }
    let notes = String(body?.notes ?? "").slice(0, 20000);
    const images = Array.isArray(body?.images) ? body.images.slice(0, MAX_IMAGES) : [];

    // 2b) Optional: draft straight from texts in the Inbox (photos are fetched from Twilio here).
    let heard: string[] = [];
    let sentOn = localDate();
    const ids = Array.isArray(body?.messageIds) ? body.messageIds.slice(0, 30).map(Number).filter(Boolean) : [];
    if (ids.length) {
      const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
      const r = await fetch(`${supaUrl}/rest/v1/inbound_messages?select=id,body,media,received_at&id=in.(${ids.join(",")})&order=received_at.asc`, {
        headers: { apikey: service, Authorization: `Bearer ${service}` },
      });
      const rows = r.ok ? await r.json() : [];
      const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID"), tok = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
      const texts: string[] = [];
      if (rows[0]?.received_at) sentOn = localDate(Date.parse(rows[0].received_at));
      for (const row of rows) {
        if (row.body) texts.push(row.body);
        const saidHere: string[] = [];
        for (const m of (row.media ?? [])) {
          const type = String(m.content_type ?? "");
          // The media link names the Twilio account it belongs to; use that account ID with our auth token.
          const urlSid = String(m.url ?? "").match(/Accounts\/(AC[0-9a-f]{32})/i)?.[1] ?? "";
          if (urlSid && sid !== urlSid) console.error("Twilio SID secret doesn't match the account in the media link", JSON.stringify({ secretLength: sid.length, secretStartsAC: sid.startsWith("AC") }));
          const useSid = urlSid || sid;
          const twAuth: Record<string, string> = useSid && tok ? { Authorization: "Basic " + btoa(`${useSid}:${tok}`) } : {};
          if (type.startsWith("audio/") || type === "video/3gpp" || type === "video/mp4") {
            // Voice memo: transcribe with Deepgram, then treat it as notes.
            const said = await transcribe(m.url, type, twAuth);
            if (said) saidHere.push(said);
            texts.push(said ? `[Voice memo transcript]: ${said}` : "[A voice memo couldn't be transcribed. Ask the mechanic to resend it or type the key details.]");
            continue;
          }
          if (!type.startsWith("image/")) { texts.push(`[A ${type || "file"} was attached that can't be read automatically.]`); continue; }
          // An image format Claude cannot read used to be relabelled "image/jpeg" and sent
          // anyway, so it arrived as bytes claiming to be something they were not and read as
          // nothing: no parts, no error, an invoice that looked complete. Say so instead, and
          // skip the download while we are at it. HEIC is the one to expect here -- none has
          // arrived yet, because the carrier transcodes, but that is not a guarantee.
          if (!OK_TYPES.includes(type)) {
            texts.push(`[A ${type} photo was attached. QuickTurn can't read that format — ask for a screenshot of the receipt instead.]`);
            console.error("Unreadable image type", type);
            continue;
          }
          if (images.length >= MAX_IMAGES) continue;
          try {
            const res = await fetch(m.url, { headers: twAuth });
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.length > 3_700_000) { texts.push("[A photo was too large to read; ask for a smaller photo.]"); continue; }
            let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            images.push({ media_type: type, data: btoa(bin) });
          } catch (_) { /* skip unreadable media */ }
        }

        // Keep what was said on the message itself. Transcription happened here and nowhere
        // else, so without this the words exist only inside this one response -- the queue
        // could never show them again, and nothing could be checked after the fact.
        if (saidHere.length) {
          await fetch(`${supaUrl}/rest/v1/inbound_messages?id=eq.${row.id}`, {
            method: "PATCH",
            headers: { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json", Prefer: "return=minimal" },
            body: JSON.stringify({ transcript: saidHere.join("\n") }),
          }).catch((e) => console.error("Could not save transcript", String(e)));
        }
      }
      heard = texts;
      notes = [texts.join("\n"), notes].filter(Boolean).join("\n").slice(0, 20000);
    }
    if (!notes.trim() && images.length === 0) return json({ error: "Add job notes or a receipt photo." }, 400);
    if (images.length === 0 && heard.length && heard.every((h) => h.startsWith("[A voice memo couldn't"))) {
      return json({ error: "The voice memo couldn't be turned into text. Ask the mechanic to resend it or type the details.", heard }, 422);
    }

    const content: unknown[] = [];
    for (const img of images) {
      const type = String(img?.media_type ?? "");
      const data = String(img?.data ?? "");
      if (!OK_TYPES.includes(type) || !data || data.length > MAX_IMAGE_B64) continue;
      content.push({ type: "image", source: { type: "base64", media_type: type, data } });
    }
    content.push({ type: "text", text: `Notes sent on: ${sentOn}\nJob notes:\n"""\n${notes || "(no notes, use the receipt photos)"}\n"""` });

    // 3) Ask Claude, forcing the structured answer.
    const apiKey = secret("ANTHROPIC_API_KEY", "Anthropic API Key");
    if (!apiKey) return json({ error: "The AI key isn't set up yet (ANTHROPIC_API_KEY)." }, 500);
    // Fail with the actual reason rather than letting Anthropic return a 404 we can't explain.
    if (MODEL_PROBLEM) { console.error(MODEL_PROBLEM); return json({ error: MODEL_PROBLEM }, 500); }
    const tools = [{
      name: "invoice_draft",
      description: "Return the invoice data for this job.",
      input_schema: SCHEMA,
      // Guarantees the answer matches the schema exactly, instead of hoping the prompt holds. The
      // retry loop below stays as a backstop, but should now fire rarely.
      strict: true,
    }];
    const messages: unknown[] = [{ role: "user", content }];
    const ask = () => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        // max_tokens covers thinking *and* the answer together, so this needs more room than the
        // invoice alone. Too low and a draft truncates mid-answer.
        max_tokens: 16000,
        // Set explicitly because the default differs by model: Opus 5 and Sonnet 5 think adaptively
        // when this is omitted, Opus 4.8 does not think at all. Without it, changing
        // ANTHROPIC_MODEL would quietly change how carefully invoices are drafted.
        thinking: { type: "adaptive" },
        system: SYSTEM, tools, tool_choice: { type: "auto" }, messages,
      }),
    });
    let draft: Record<string, unknown> | null = null;
    let out: Record<string, unknown> = {};
    for (let attempt = 1; attempt <= 3 && !hasContent(draft); attempt++) {
      const ai = await ask();
      if (!ai.ok) {
        const detail = await ai.text();
        console.error("Anthropic error", ai.status, detail.slice(0, 500));
        return json({ error: `QuickTurn AI couldn't draft this (error ${ai.status}). Try again or fill it in by hand.` }, 502);
      }
      out = await ai.json();
      const blocks = (out?.content ?? []) as { type: string; id?: string; input?: Record<string, unknown>; text?: string }[];
      const tool = blocks.find((b) => b.type === "tool_use");
      draft = tool?.input ?? null;
      if (!hasContent(draft)) {
        // Fallback: pull a JSON object out of a plain-text answer.
        const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
        const m = text.match(/\{[\s\S]*\}/);
        try { if (m) draft = JSON.parse(m[0]); } catch (_) { /* keep trying */ }
      }
      if (!hasContent(draft)) {
        console.error("Empty draft on attempt", attempt, JSON.stringify(blocks.map((b) => ({ type: b.type, input: b.input }))).slice(0, 500));
        if (tool?.id) {
          // Tell the model its call was empty so the next try fills it in.
          messages.push({ role: "assistant", content: blocks });
          messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, is_error: true,
            content: "That call was empty. Call invoice_draft again with every field filled in from the job notes." }] });
        }
      }
    }
    if (!hasContent(draft)) {
      if (autoRun) {
        await markAuto(supaUrl, autoRun, "The AI returned no draft; needs a person");
        return json({ ok: false, did: "no draft" }, 502);
      }
      return json({ error: "QuickTurn AI didn't return a draft. Try again." }, 502);
    }
    if (autoRun) return await finishAuto(autoRun, draft, notes, sentOn, supaUrl);
    return json({ draft, heard, usage: out?.usage ?? null });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong drafting this invoice." }, 500);
  }
});
