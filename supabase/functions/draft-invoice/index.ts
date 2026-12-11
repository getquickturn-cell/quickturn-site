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
// Two jobs: draft an invoice (default), or {action:"send"} to text a finished invoice image to a mechanic.
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by Supabase automatically.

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
    "work", "laborHours", "laborRate", "driveHours", "roadCall", "parts", "extras", "note",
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
function hasContent(d: Record<string, unknown> | null): boolean {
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
  const lines = [
    `Invoice ${number} for ${billTo}${total ? `, ${total}` : ""}.`,
    "",
    "Attached:",
    `  ${base}.csv — import straight into QuickBooks`,
    attachments.length > 1 ? `  ${base}.pdf — a copy of the invoice` : "",
    "",
    "The invoice image was texted to you separately; that is the one to forward to your customer.",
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
    if (cronSecret && cronKey === cronSecret) return await waitingAlert(supaUrl);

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
    const body = await req.json().catch(() => ({}));
    if (body?.action === "send") return await sendInvoice(body, supaUrl);
    if (body?.action === "media") return await fetchMedia(body, supaUrl);
    if (body?.action === "email") return await emailInvoice(body);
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
    if (!hasContent(draft)) return json({ error: "QuickTurn AI didn't return a draft. Try again." }, 502);
    return json({ draft, heard, usage: out?.usage ?? null });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong drafting this invoice." }, 500);
  }
});
