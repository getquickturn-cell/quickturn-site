// QuickTurn: sms-inbound (Supabase Edge Function)
// Twilio calls this when a mechanic texts the QuickTurn number. It saves the text + photos to
// inbound_messages so they show up in the app's Inbox.
//
// IMPORTANT: turn OFF "Verify JWT" for this function (Twilio can't send a Supabase login).
// Security comes from checking Twilio's signature instead.
//
// Secrets (Edge Functions > Secrets):
//   TWILIO_AUTH_TOKEN   from the Twilio console (used to verify requests really come from Twilio)
//   TWILIO_ACCOUNT_SID  only needed to text the team on a new job -- see sendTeamAlert below
// Provided automatically: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

// Find a secret even if it was saved with spaces, different capitals, or a small typo.
function secret(...names: string[]): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const env = Deno.env.toObject();
  for (const n of names) if (env[n]?.trim()) return env[n].trim();
  const wanted = names.map(norm);
  for (const [k, v] of Object.entries(env)) if (v?.trim() && wanted.includes(norm(k))) return v.trim();
  return "";
}

const twiml = (msg?: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${msg ? `<Message>${msg.replace(/[<&>]/g, "")}</Message>` : ""}</Response>`,
    { headers: { "Content-Type": "text/xml" } },
  );

function normalizePhone(p: string): string {
  const d = (p || "").replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return p.startsWith("+") ? "+" + d : d;
}

/**
 * Text the team that a job came in, if that is turned on in Settings.
 *
 * Settings live in `app_settings`, one row keyed `app`, read fresh on every text rather than
 * cached -- this function is a different process from the browser, so a toggle flipped in the
 * app has no other way to reach it. Reading it is one more fetch per text, which at pilot volume
 * (five mechanics, a handful of jobs a day) costs nothing worth avoiding.
 *
 * Every number alerted independently, with its own try/catch: a typo'd number failing to send
 * must not stop a good one from being texted, and one failure should not look like a config
 * problem with the whole feature.
 */
async function sendTeamAlert(
  supaUrl: string, headers: Record<string, string>, what: string, mechName: string | null, from: string,
) {
  try {
    const r = await fetch(`${supaUrl}/rest/v1/app_settings?select=data&id=eq.app&limit=1`, { headers });
    if (!r.ok) return; // table may not exist yet -- nothing to alert, nothing to crash
    const row = (await r.json())[0];
    const data = row?.data ?? {};
    if (!data.notifyOnNewJob) return;

    const numbers: string[] = (Array.isArray(data.notifyNumbers) ? data.notifyNumbers : [])
      .map((n: unknown) => normalizePhone(String(n ?? "")))
      .filter((n: string) => /^\+1\d{10}$/.test(n));
    if (!numbers.length) return;

    const sid = secret("TWILIO_ACCOUNT_SID", "Twilio account SID");
    const token = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
    if (!sid || !token) {
      console.error("Cannot text the team: TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN missing");
      return;
    }

    const who = mechName || `an unrecognized number (${from})`;
    const body = `QuickTurn: New job from ${who}. Got ${what}. Open the app to see it.`;

    await Promise.all(numbers.map(async (to) => {
      try {
        const form = new URLSearchParams({ To: to, Body: body,
          MessagingServiceSid: secret("TWILIO_MESSAGING_SERVICE_SID") || "MG4be66452cab58c2fb7ac51a0ca8f0c0e" });
        const tw = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: "POST",
          headers: { Authorization: "Basic " + btoa(`${sid}:${token}`), "Content-Type": "application/x-www-form-urlencoded" },
          body: form,
        });
        if (!tw.ok) console.error("Team alert failed", to, tw.status, await tw.text());
      } catch (e) {
        console.error("Team alert failed", to, e);
      }
    }));
  } catch (e) {
    // Never let the team alert take down the mechanic's own acknowledgement.
    console.error("sendTeamAlert", e);
  }
}

async function validTwilioSignature(url: string, params: URLSearchParams, signature: string, token: string) {
  const keys = [...new Set([...params.keys()])].sort();
  let data = url;
  for (const k of keys) data += k + (params.get(k) ?? "");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  try {
    const supaUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const token = secret("TWILIO_AUTH_TOKEN", "Twilio auth token", "Wtilio auth token");
    const raw = await req.text();
    const params = new URLSearchParams(raw);

    // Twilio signs the exact public URL it called.
    const publicUrl = `${supaUrl}/functions/v1/sms-inbound`;
    const sig = req.headers.get("X-Twilio-Signature") ?? "";
    if (!token || !(await validTwilioSignature(publicUrl, params, sig, token))) {
      console.error("Rejected: bad or missing Twilio signature", JSON.stringify({ tokenFound: !!token, tokenLength: token.length, hasSignature: !!sig, twilioSecretNames: Object.keys(Deno.env.toObject()).filter((k) => /t?w?ilio|auth/i.test(k)) }));
      return new Response("Forbidden", { status: 403 });
    }

    const from = normalizePhone(params.get("From") ?? "");
    const body = (params.get("Body") ?? "").slice(0, 5000);
    const n = Math.min(parseInt(params.get("NumMedia") ?? "0", 10) || 0, 10);
    const media: { url: string; content_type: string }[] = [];
    for (let i = 0; i < n; i++) {
      const url = params.get(`MediaUrl${i}`);
      if (url) media.push({ url, content_type: params.get(`MediaContentType${i}`) ?? "" });
    }

    const headers = { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" };
    // Which mechanic is this?
    // Any of the mechanic's three numbers. Equality on each rather than an array contains:
    // this match decides whether a real job is recognised or answered with "we don't know this
    // number", so it uses the simplest query that can be verified by reading it.
    const enc = encodeURIComponent(from);
    const match = `or=(sms_phone.eq.${enc},sms_phone2.eq.${enc},sms_phone3.eq.${enc})`;
    const m = await fetch(`${supaUrl}/rest/v1/mechanics?select=id,data&${match}&limit=1`, { headers });
    const mech = m.ok ? (await m.json())[0] : null;

    // The last text we already have from this number. One query answers two questions: is this
    // their first text ever, and is this the start of a new job or the middle of one they are
    // still describing? Asked before the insert, so it describes the previous message.
    const prior = await fetch(
      `${supaUrl}/rest/v1/inbound_messages?select=received_at&from_phone=eq.${encodeURIComponent(from)}&order=received_at.desc&limit=1`,
      { headers },
    );
    const lastSeen: string | undefined = prior.ok ? (await prior.json())[0]?.received_at : undefined;
    const firstText = prior.ok && !lastSeen;

    // A mechanic writing up one job often sends two or three texts and a photo in a row.
    // Acknowledging each would be three texts for one invoice -- billable, and irritating to
    // somebody standing next to a truck. So the acknowledgement fires only on the text that
    // starts a burst, and the rest of the burst is silent.
    //
    // Short window on purpose. The two ways this can be wrong are not equal: acknowledging
    // twice for one job is mild annoyance, while staying silent on a real job is the failure
    // this whole branch exists to prevent. A burst describing one truck arrives inside a minute;
    // a mechanic working through a yard can start the next job a few minutes later and must
    // still hear back. So the window covers the burst and nothing more.
    const QUIET_MS = 3 * 60 * 1000;
    const newBurst = !lastSeen || (Date.now() - Date.parse(lastSeen)) > QUIET_MS;

    const WELCOME = "QuickTurn LLC: Thanks for texting! We'll turn your job notes into invoices. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";
    // Promised in WELCOME above, so it has to exist. Twilio answers HELP itself when Advanced
    // Opt-Out is on; this covers the case where it is not.
    const HELP = "QuickTurn LLC: Text your job notes or send a voice memo and we'll turn it into an invoice and text it back. Msg & data rates may apply. Reply STOP to opt out.";

    // Answer the mechanic AND keep a copy, so the review screen can show the conversation
    // rather than only the mechanic's half of it. Awaited before the response goes back:
    // returning is what tells Twilio we are finished, and anything still in flight after that
    // may simply never run.
    //
    // A failure to save is logged and swallowed. The reply is the point; the copy is bookkeeping,
    // and withholding an acknowledgement because bookkeeping failed would leave a mechanic
    // standing by a truck wondering whether their job arrived.
    const said = async (msg: string, kind: "ack" | "welcome") => {
      try {
        const r = await fetch(`${supaUrl}/rest/v1/outbound_messages`, {
          method: "POST",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify([{
            to_phone: from, mechanic_id: mech?.id ?? null, body: msg.slice(0, 1600), kind,
          }]),
        });
        // The usual cause is supabase/schema.sql not having been run since this shipped.
        if (!r.ok) console.error("Could not record the reply", r.status, (await r.text()).slice(0, 200));
      } catch (e) {
        console.error("Could not record the reply", String(e));
      }
      return twiml(msg);
    };

    const ins = await fetch(`${supaUrl}/rest/v1/inbound_messages`, {
      method: "POST",
      headers: { ...headers, Prefer: "resolution=ignore-duplicates" },
      body: JSON.stringify({ from_phone: from, mechanic_id: mech?.id ?? null, body, media, twilio_sid: params.get("MessageSid") }),
    });
    // The insert is what makes the job exist. If it failed, nobody will ever see this text, so
    // saying "got it" would be a lie that leaves the mechanic waiting all day for an invoice
    // that was never coming. Tell them instead, while they are still holding the phone.
    if (!ins.ok) {
      console.error("Insert failed", ins.status, await ins.text());
      return await said("QuickTurn: Something went wrong on our end and we did not get that. Please send it again in a few minutes.", "ack");
    }

    const typed = body.trim();
    const isDone = /^done[.!]*$/i.test(typed);
    const isHelp = /^(help|info)[.!]*$/i.test(typed);

    // Name what arrived, so the acknowledgement can confirm it rather than be generic. "Got your
    // voice memo" tells a mechanic the recording itself made it, which is the one part of this
    // they have no other way to check.
    const hasAudio = media.some((x) => /^audio\/|^video\/(3gpp|mp4)/.test(x.content_type));
    const what = hasAudio ? "your voice memo" : (media.length && !typed ? "your photo" : "your job notes");
    const gotJob = !!(typed || media.length) && !isDone && !isHelp;

    // Told once per job, same debounce as the mechanic's own acknowledgement, and before any of
    // the reply branches below -- including the unrecognized-number one, since a job from a
    // number nobody has set up yet is the job most likely to sit unseen otherwise. Awaited: this
    // function's response is what tells Twilio the request is finished, so anything fired after
    // returning might never run.
    // Not a new job if the mechanic is answering a question QuickTurn asked them.
    //
    // `newBurst` is a three-minute quiet window, which is a good proxy for "new job" right up
    // until something starts asking mechanics questions. The auto-ask toggle texts them four
    // minutes after their last text, so their reply always lands outside the window and always
    // looked like a brand new job: the team got "New job from X" for a one-word PO reply, and an
    // alert that cries new job for a reply stops meaning anything.
    //
    // Two hours because an unanswered question should not silence the alert forever. A mechanic
    // who ignores an ask and texts a real job the next morning is a new job again.
    let answeringAsk = false;
    if (mech?.id && newBurst && gotJob) {
      const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const q = `select=id&status=eq.new&mechanic_id=eq.${encodeURIComponent(String(mech.id))}`
        + `&asked_at=gte.${encodeURIComponent(since)}&limit=1`;
      const a = await fetch(`${supaUrl}/rest/v1/inbound_messages?${q}`, { headers });
      // Fails open: an error here means the team hears about a job, which is the safe way round.
      if (a.ok) answeringAsk = ((await a.json().catch(() => []))?.length ?? 0) > 0;
      else console.error("Could not check for an open question", a.status);
    }

    if (newBurst && gotJob && !answeringAsk) {
      await sendTeamAlert(supaUrl, headers, what, mech?.data?.businessName ?? null, from);
    }

    // HELP first, and before the unknown-number branch: it is answered for everyone, because the
    // welcome we are required to send promises it to everyone.
    if (isHelp) return await said(HELP, "ack");

    if (!mech) return await said(firstText
      ? WELCOME + " We don't recognize this number yet, so reply with your name and business and we'll get you set up."
      : "QuickTurn: We don't recognize this number yet. Reply with your name and business and we'll get you set up.",
      firstText ? "welcome" : "ack");

    // A mechanic's first text is almost always their first job, not a hello. The carrier-required
    // welcome goes out either way, but on its own it confirms the service exists and says nothing
    // about whether the job landed -- so the first job of every new mechanic, the one where they
    // have least reason to trust this, was the one job we never acknowledged. Both together still
    // fit inside the two segments the welcome alone already costs.
    if (firstText) {
      return await said(WELCOME + (gotJob ? ` Got ${what}. We'll text your invoice back shortly.` : ""), "welcome");
    }

    if (isDone) return await said("QuickTurn: Got it! We're putting your invoice together and will text it back to you shortly. Reply STOP to opt out.", "ack");

    // Any text carrying a job gets an answer, not only the ones that say "done".
    //
    // Before this, only the literal word "done" was acknowledged, so a mechanic who texted their
    // notes heard nothing -- and a voice memo, which carries no body text at all, could never
    // match it, meaning every single memo was answered with silence. They had no way to tell
    // whether QuickTurn had the job or had dropped it. An imperfect invoice is survivable;
    // nothing coming back is not.
    //
    // Plain punctuation on purpose: an em dash would push the message out of GSM-7 into UCS-2,
    // halving the characters per segment and splitting it into two billable texts.
    if (newBurst && gotJob) {
      return await said(`QuickTurn: Got ${what}. We're putting the invoice together and will text it back shortly. Reply STOP to opt out.`, "ack");
    }

    return twiml();
  } catch (e) {
    console.error(e);
    return twiml();
  }
});
