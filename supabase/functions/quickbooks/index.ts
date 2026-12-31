// QuickTurn: quickbooks (Supabase Edge Function)
//
// Connects a mechanic's QuickBooks Online company to QuickTurn (Intuit OAuth 2.0) and creates
// their approved invoices directly in QuickBooks -- the fix for QuickBooks refusing CSV invoice
// imports whenever sales tax is switched on.
//
// IMPORTANT: turn OFF "Verify JWT" for this function. Intuit's redirect (and a mechanic opening
// their connect link) cannot carry a Supabase login. Every team action below checks the caller's
// login itself, the same way draft-invoice does.
//
// Routes
//   GET  /quickbooks/start?s=STATE      mechanic opens their connect link -> sent to Intuit sign-in
//   GET  /quickbooks/callback?...       Intuit sends them back here; tokens saved; -> thank-you page
//   POST /quickbooks {action:"link", mechanicId}        team: make a connect link for a mechanic
//   POST /quickbooks {action:"status"}                  team: which mechanics are connected
//   POST /quickbooks {action:"invoice", invoiceId}      team: create/update the invoice in QBO
//   POST /quickbooks {action:"disconnect", mechanicId}  team: revoke and forget the connection
//
// Secrets (Edge Functions > Secrets)
//   QBO_CLIENT_ID / QBO_CLIENT_SECRET   from Intuit Developer > Keys and credentials
//   QBO_ENV                              "sandbox" (default) or "production" -- must match the keys
//   ALLOWED_EMAILS                       same team allow-list draft-invoice uses
// Provided automatically: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY

// Prices come from the same calc() the app and the invoice image use, so QuickBooks gets the
// exact lines the customer saw. Pinned to a commit: a deploy from the dashboard editor cannot
// reach files outside this function's folder.
import { calc, dueDays, num, taxLabel, termsOf } from "https://raw.githubusercontent.com/getquickturn-cell/quickturn-site/4538ccbc7ffe572e68b3271513008e04fa542045/app/js/core.js";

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
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
// Supabase serves HTML from *.supabase.co as plain text, so every page a person sees lives on
// getquickturn.com and this function only redirects there.
const SITE = "https://getquickturn.com";
const redirect = (to: string) => new Response(null, { status: 302, headers: { Location: to } });

const SUPA = Deno.env.get("SUPABASE_URL") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const db = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
const REDIRECT_URI = `${SUPA}/functions/v1/quickbooks/callback`;
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR = "75";

const qboEnv = () => (secret("QBO_ENV") || "sandbox").toLowerCase() === "production" ? "production" : "sandbox";
const apiBase = (env: string) => env === "production"
  ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com";

// ---------- Intuit's discovery document (endpoints are read from it, not hard-coded) ----------
let discovery: Record<string, Record<string, string>> = {};
async function endpoints(env: string) {
  if (discovery[env]) return discovery[env];
  const url = env === "production"
    ? "https://developer.api.intuit.com/.well-known/openid_configuration"
    : "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration";
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Intuit discovery document unavailable (${r.status})`);
  discovery[env] = await r.json();
  return discovery[env];
}

// ---------- small database helpers (service role; RLS keeps the browser out of these tables) ----------
async function dbGet(path: string) {
  const r = await fetch(`${SUPA}/rest/v1/${path}`, { headers: db });
  if (!r.ok) throw new Error(`Database read failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return await r.json();
}
async function dbWrite(method: string, path: string, body: unknown, prefer = "return=minimal") {
  const r = await fetch(`${SUPA}/rest/v1/${path}`, { method, headers: { ...db, Prefer: prefer }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Database write failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return prefer.includes("representation") ? await r.json() : null;
}

// ---------- team login check ----------
async function teamUser(req: Request) {
  const who = await fetch(`${SUPA}/auth/v1/user`, { headers: { Authorization: req.headers.get("Authorization") ?? "", apikey: ANON } });
  if (!who.ok) return null;
  const user = await who.json();
  const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(String(user?.email ?? "").toLowerCase()) ? user : null;
}

// ---------- tokens ----------
const basicAuth = () => "Basic " + btoa(`${secret("QBO_CLIENT_ID")}:${secret("QBO_CLIENT_SECRET")}`);

async function tokenRequest(env: string, form: Record<string, string>) {
  const ep = await endpoints(env);
  // One retry on a network or 5xx failure; a 4xx is a real answer and is returned as-is.
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(ep.token_endpoint, {
        method: "POST",
        headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form),
      });
      const tid = r.headers.get("intuit_tid");
      const body = await r.json().catch(() => ({}));
      if (r.status >= 500 && attempt < 2) continue;
      return { ok: r.ok, status: r.status, body, tid };
    } catch (e) {
      if (attempt >= 2) throw e;
    }
  }
}

const expiresAt = (seconds: number) => new Date(Date.now() + (Number(seconds) || 3600) * 1000).toISOString();

class ReconnectNeeded extends Error {}
// Something on the invoice itself needs fixing before QuickBooks will take it (not a server fault).
class NeedsFix extends Error {}

// A connection with a valid access token, refreshed only when it is about to expire.
async function liveConnection(mechanicId: string) {
  const rows = await dbGet(`qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}&select=*`);
  const c = rows[0];
  if (!c) throw new ReconnectNeeded("This mechanic hasn't connected QuickBooks yet.");
  if (c.needs_reconnect) throw new ReconnectNeeded("QuickBooks needs to be reconnected for this mechanic.");
  if (Date.parse(c.access_expires_at) - Date.now() > 5 * 60 * 1000) return c;

  if (Date.parse(c.refresh_expires_at) <= Date.now()) {
    await dbWrite("PATCH", `qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, { needs_reconnect: true, updated_at: new Date().toISOString() });
    throw new ReconnectNeeded("The QuickBooks connection expired. Send the mechanic a new connect link.");
  }
  const t = await tokenRequest(c.env, { grant_type: "refresh_token", refresh_token: c.refresh_token });
  if (!t.ok) {
    console.error("QBO refresh failed", t.status, JSON.stringify(t.body).slice(0, 300), "intuit_tid", t.tid);
    if (t.body?.error === "invalid_grant") {
      await dbWrite("PATCH", `qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, { needs_reconnect: true, updated_at: new Date().toISOString() });
      throw new ReconnectNeeded("QuickBooks needs to be reconnected for this mechanic (the sign-in was revoked or expired).");
    }
    throw new Error(`Couldn't refresh the QuickBooks sign-in (${t.status}).`);
  }
  // Intuit rotates refresh tokens: always keep the newest one.
  const upd = {
    access_token: t.body.access_token,
    refresh_token: t.body.refresh_token ?? c.refresh_token,
    access_expires_at: expiresAt(t.body.expires_in),
    refresh_expires_at: expiresAt(t.body.x_refresh_token_expires_in ?? 8640000),
    updated_at: new Date().toISOString(),
  };
  await dbWrite("PATCH", `qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, upd);
  return { ...c, ...upd };
}

// ---------- QuickBooks API ----------
async function qbo(c: Record<string, string>, method: string, path: string, body?: unknown) {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${apiBase(c.env)}/v3/company/${c.realm_id}/${path}${sep}minorversion=${MINOR}`;
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${c.access_token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const tid = r.headers.get("intuit_tid");
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    // intuit_tid is what Intuit support asks for when tracing a failed call.
    const detail = out?.Fault?.Error?.map((e: Record<string, string>) => `${e.Message}${e.Detail ? `: ${e.Detail}` : ""}`).join("; ") || JSON.stringify(out).slice(0, 300);
    console.error("QBO API error", method, path.split("?")[0], r.status, detail, "intuit_tid", tid);
    if (r.status === 401) throw new ReconnectNeeded("QuickBooks rejected the sign-in. Reconnect QuickBooks for this mechanic.");
    throw new Error(`QuickBooks said: ${detail}`);
  }
  return out;
}
const query = (c: Record<string, string>, q: string) => qbo(c, "GET", `query?query=${encodeURIComponent(q)}`);
const esc = (s: string) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

// ---- the mechanic's customer list -------------------------------------------------------------
//
// Copied into qbo_customers so the app can spell each customer the way the mechanic's books do
// ("Bryt Landscaping", not the "Bright Landscaping" a voice memo turns into). Names and contact
// details only; refreshed on connect, when the app finds the copy stale, and as we add customers.
// Deleted with the connection on disconnect.

// Same reduction as normName() in app/js/core.js: case, punctuation and LLC/Inc/Co don't count.
function normName(s: unknown) {
  return String(s ?? "").toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(l\.?l\.?c|inc|incorporated|co|corp|corporation|company|ltd|limited|pllc|llp)\b\.?/g, " ")
    .replace(/\s+/g, " ").trim();
}

function customerRow(mechanicId: string, x: Record<string, any>) {
  const a = x.BillAddr ?? {};
  const addr = [a.Line1, a.Line2, [a.City, a.CountrySubDivisionCode].filter(Boolean).join(", "), a.PostalCode]
    .filter((v) => v && String(v).trim()).join(" ").trim();
  return {
    mechanic_id: mechanicId, qbo_id: String(x.Id), display_name: String(x.DisplayName ?? "").slice(0, 200),
    company_name: x.CompanyName ? String(x.CompanyName).slice(0, 200) : null,
    email: x.PrimaryEmailAddr?.Address ?? null, phone: x.PrimaryPhone?.FreeFormNumber ?? null,
    bill_address: addr || null, updated_at: new Date().toISOString(),
  };
}

async function syncCustomers(c: Record<string, string>, mechanicId: string) {
  const rows: Record<string, unknown>[] = [];
  for (let start = 1; start <= 10000; start += 1000) {
    const page = (await query(c, `select * from Customer where Active = true STARTPOSITION ${start} MAXRESULTS 1000`))
      ?.QueryResponse?.Customer ?? [];
    for (const x of page) if (x.DisplayName) rows.push(customerRow(mechanicId, x));
    if (page.length < 1000) break;
  }
  // Replace, not merge: a customer deleted or made inactive in QuickBooks should stop being offered.
  await dbWrite("DELETE", `qbo_customers?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, undefined);
  for (let i = 0; i < rows.length; i += 500) {
    await dbWrite("POST", "qbo_customers?on_conflict=mechanic_id,qbo_id", rows.slice(i, i + 500), "resolution=merge-duplicates,return=minimal");
  }
  const at = new Date().toISOString();
  await dbWrite("PATCH", `qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, { customers_synced_at: at });
  return { count: rows.length, syncedAt: at };
}

async function findOrCreateCustomer(c: Record<string, string>, job: Record<string, unknown>, mechanicId: string) {
  const name = String(job.billTo ?? "").trim().slice(0, 100);
  if (!name) throw new NeedsFix("This invoice has no customer name, which QuickBooks requires.");
  const found = await query(c, `select Id, DisplayName from Customer where DisplayName = '${esc(name)}'`);
  const hit = found?.QueryResponse?.Customer?.[0];
  if (hit) return hit.Id;
  // Not spelled exactly as in their books, but plainly the same customer ("Summit Freight Lines"
  // for "Summit Freight Lines LLC"): use theirs rather than add a near-duplicate. Only when the
  // names reduce to the same thing and exactly one customer does -- anything looser is a guess,
  // and guesses are made in the app, where a person sees them.
  const key = normName(name);
  if (key) {
    const same = (await dbGet(`qbo_customers?mechanic_id=eq.${encodeURIComponent(mechanicId)}&select=qbo_id,display_name`))
      .filter((r: Record<string, string>) => normName(r.display_name) === key);
    if (same.length === 1) return same[0].qbo_id;
  }
  const cust: Record<string, unknown> = { DisplayName: name };
  const addr = String(job.billAddress ?? "").trim();
  if (addr) cust.BillAddr = { Line1: addr.slice(0, 500) };
  const contact = String(job.billContact ?? "").trim();
  if (contact) cust.Notes = `Contact: ${contact}`.slice(0, 2000);
  const made = await qbo(c, "POST", "customer", cust);
  // Keep the copy current, so the next invoice for them is matched without a full refresh.
  try {
    await dbWrite("POST", "qbo_customers?on_conflict=mechanic_id,qbo_id", [customerRow(mechanicId, made.Customer)],
      "resolution=merge-duplicates,return=minimal");
  } catch (e) { console.error("Could not record the new customer", e); }
  return made.Customer.Id;
}

// One QuickBooks product/service per kind of line (Labor, Parts...), created on first use.
async function itemFor(c: Record<string, string>, kind: string, cache: Map<string, string>) {
  if (cache.has(kind)) return cache.get(kind)!;
  const found = await query(c, `select Id, Name from Item where Name = '${esc(kind)}'`);
  let id = found?.QueryResponse?.Item?.[0]?.Id;
  if (!id) {
    const acct = await query(c, "select Id, Name from Account where AccountType = 'Income' MAXRESULTS 1");
    const income = acct?.QueryResponse?.Account?.[0];
    if (!income) throw new Error("This QuickBooks company has no income account to put sales in.");
    const made = await qbo(c, "POST", "item", { Name: kind, Type: "Service", IncomeAccountRef: { value: income.Id } });
    id = made.Item.Id;
  }
  cache.set(kind, id);
  return id;
}

// The tax code to put on the invoice, so QuickBooks shows the mechanic's own rate, not just the
// right dollars under someone else's label.
//   1. A code in their QuickBooks whose rates add up to exactly the mechanic's rate.
//   2. Otherwise, with sales tax they manage themselves: create one ("Sales tax 7.25% (QuickTurn)"),
//      filed under the agency their default tax code reports to -- their state, for nearly every
//      mechanic -- or their only agency.
//   3. Automated sales tax (Intuit manages the codes; ours cannot be created there): their default
//      code, with QuickTurn's amount as the override, and a note that the label may not match.
async function taxCodeFor(c: Record<string, string>, rate: number, taxPrefs: Record<string, any>) {
  const rates = (await query(c, "select * from TaxRate where Active = true"))?.QueryResponse?.TaxRate ?? [];
  const codes = (await query(c, "select * from TaxCode where Active = true"))?.QueryResponse?.TaxCode ?? [];
  const rateOf = new Map(rates.map((r: Record<string, any>) => [String(r.Id), Number(r.RateValue)]));
  const usable = codes.filter((t: Record<string, any>) => t.Taxable && /^\d+$/.test(String(t.Id)));
  const total = (t: Record<string, any>) => (t.SalesTaxRateList?.TaxRateDetail ?? [])
    .reduce((sum: number, d: Record<string, any>) => sum + (rateOf.get(String(d.TaxRateRef?.value)) ?? NaN), 0);

  const exact = usable.find((t: Record<string, any>) => Math.abs(total(t) - rate) < 0.0001);
  if (exact) return { id: String(exact.Id), note: "" };

  const defaultId = String(taxPrefs?.TaxGroupCodeRef?.value ?? "");
  const fallback = usable.find((t: Record<string, any>) => String(t.Id) === defaultId) ?? usable[0];

  if (taxPrefs?.PartnerTaxEnabled) {
    return fallback
      ? { id: String(fallback.Id), note: `QuickBooks' automated sales tax has no ${rate}% rate, so the tax amount is QuickTurn's but its label in QuickBooks may show a different rate.` }
      : null;
  }

  const defaultRate = fallback?.SalesTaxRateList?.TaxRateDetail?.[0]?.TaxRateRef?.value;
  let agency = rates.find((r: Record<string, any>) => String(r.Id) === String(defaultRate))?.AgencyRef?.value;
  if (!agency) {
    const agencies = (await query(c, "select * from TaxAgency"))?.QueryResponse?.TaxAgency ?? [];
    agency = agencies[0]?.Id ?? (await qbo(c, "POST", "taxagency", { DisplayName: "Sales tax" })).TaxAgency.Id;
  }
  const name = `Sales tax ${rate}% (QuickTurn)`;
  const made = await qbo(c, "POST", "taxservice/taxcode", {
    TaxCode: name,
    TaxRateDetails: [{ TaxRateName: name, RateValue: String(rate), TaxAgencyId: String(agency), TaxApplicableOn: "Sales" }],
  });
  return { id: String(made.TaxCodeId), note: `Added a ${rate}% sales tax rate to their QuickBooks to match QuickTurn.` };
}

// Days until due from free-text terms ("Due on receipt", "Net 30", "two weeks") now comes from
// core.js, the same function the app and the CSV use. Null when the words give no number, so
// QuickBooks' own default stands rather than a guess.
export { dueDays };

async function termsFor(c: Record<string, string>, terms: unknown, days: number | null) {
  const list = (await query(c, "select * from Term where Active = true"))?.QueryResponse?.Term ?? [];
  const want = String(terms ?? "").trim().toLowerCase();
  const hit = list.find((t: Record<string, any>) => String(t.Name ?? "").trim().toLowerCase() === want)
    ?? (days === null ? undefined : list.find((t: Record<string, any>) => Number(t.DueDays) === days));
  return hit ? String(hit.Id) : null;
}

// The highest plain-number invoice number already in their QuickBooks, so QuickTurn can carry on
// after it instead of reusing numbers they have already given customers. Pages through up to
// 5,000 invoices; numbers like "INV-12" or "2024-031" are not plain numbers and are skipped.
async function highestInvoiceNumber(c: Record<string, string>) {
  let highest = 0;
  let count = 0;
  for (let start = 1; start <= 5000; start += 1000) {
    const page = (await query(c, `select DocNumber from Invoice STARTPOSITION ${start} MAXRESULTS 1000`))?.QueryResponse?.Invoice ?? [];
    for (const i of page) {
      count++;
      const n = /^\d{1,9}$/.test(String(i.DocNumber ?? "").trim()) ? Number(i.DocNumber) : 0;
      if (n > highest) highest = n;
    }
    if (page.length < 1000) break;
  }
  return { highest, count };
}

async function pushInvoice(invoiceId: string) {
  const inv = (await dbGet(`invoices?id=eq.${encodeURIComponent(invoiceId)}&select=*`))[0];
  if (!inv) throw new NeedsFix("Invoice not found.");
  const mech = (await dbGet(`mechanics?id=eq.${encodeURIComponent(inv.mechanic_id)}&select=id,data`))[0];
  if (!mech) throw new NeedsFix("This invoice's mechanic profile is missing.");
  const c = await liveConnection(mech.id);
  const prior = (await dbGet(`qbo_invoice_sync?invoice_id=eq.${encodeURIComponent(inv.id)}&select=*`))[0];
  // Never create a second invoice under a number their QuickBooks already uses: the customer
  // has one invoice #1005 from them already, and two in the books is how payments get applied
  // to the wrong one. The fix is the number in QuickTurn, so say exactly which one clashes.
  if (!(prior && prior.realm_id === c.realm_id) && inv.number) {
    const clash = (await query(c, `select Id, DocNumber, TotalAmt, CustomerRef, TxnDate from Invoice where DocNumber = '${esc(String(inv.number).slice(0, 21))}'`))
      ?.QueryResponse?.Invoice?.[0];
    if (clash) {
      throw new NeedsFix(`QuickBooks already has an invoice #${clash.DocNumber} (${clash.CustomerRef?.name ?? "another customer"}, `
        + `$${Number(clash.TotalAmt).toFixed(2)}, ${clash.TxnDate}). Nothing was added. Give this invoice a number QuickBooks `
        + `has not used, and set "Next invoice number" in Settings above their highest so it doesn't happen again.`);
    }
  }
  const job = inv.data?.job ?? inv.data ?? {};
  const p = mech.data ?? {};
  const totals = calc(p, job);
  if (!totals.lines.length) throw new NeedsFix("This invoice has no line items.");

  const prefs = await qbo(c, "GET", "preferences");
  const usesSalesTax = !!prefs?.Preferences?.TaxPrefs?.UsingSalesTax;

  const customerId = await findOrCreateCustomer(c, job, mech.id);
  const cache = new Map<string, string>();
  const Line = [];
  for (const l of totals.lines) {
    Line.push({
      DetailType: "SalesItemLineDetail",
      Amount: l.amount,
      Description: String(l.desc ?? l.kind).slice(0, 4000),
      SalesItemLineDetail: {
        ItemRef: { value: await itemFor(c, l.kind, cache) },
        Qty: l.qty,
        UnitPrice: l.rate,
        // Parts are taxable in QuickTurn, and labor too when the mechanic set taxLabor. QuickBooks' own sales tax engine works out the
        // rate from the customer's address, so the total can differ a little from ours -- the
        // difference is recorded below rather than hidden.
        // With no tax to charge (rate 0%), nothing is marked taxable, or automated sales tax
        // would add its own on top.
        ...(usesSalesTax ? { TaxCodeRef: { value: l.taxable && totals.tax > 0 ? "TAX" : "NON" } } : {}),
      },
    });
  }
  // Sales tax switched OFF in this QuickBooks: QuickBooks adds no tax of its own, so the tax
  // QuickTurn charged goes in as its own line -- the same as the CSV export -- or the books
  // would understate every invoice with a taxable part on it.
  if (!usesSalesTax && totals.tax > 0) {
    Line.push({
      DetailType: "SalesItemLineDetail",
      Amount: totals.tax,
      Description: taxLabel(p),
      SalesItemLineDetail: { ItemRef: { value: await itemFor(c, "Sales Tax", cache) }, Qty: 1, UnitPrice: totals.tax },
    });
  }
  // Sales tax switched ON: QuickBooks' automated sales tax works the tax out from addresses it
  // may not have (no ship-to on a roadside job), and can land on a different number than the
  // customer was actually charged. The invoice the customer saw is the record, so QuickTurn's
  // tax is sent as an override -- Intuit honours TxnTaxDetail.TotalTax when a TxnTaxCodeRef is
  // given. With no usable tax code in this company, QuickBooks' own figure stands and the
  // difference is reported back (totalsMatch false) rather than hidden.
  let txnTax: Record<string, unknown> | null = null;
  let taxNote = "";
  if (usesSalesTax && totals.tax > 0) {
    const code = await taxCodeFor(c, num(p.partsTax), prefs?.Preferences?.TaxPrefs ?? {});
    if (code) {
      txnTax = { TxnTaxCodeRef: { value: code.id }, TotalTax: totals.tax };
      taxNote = code.note;
    }
  }

  // Terms and due date as the mechanic set them in QuickTurn, not QuickBooks' company default:
  // what they said for this job ("net 15 on this one") if anything, else their Settings.
  const txnDate = job.date ? String(job.date).slice(0, 10) : "";
  const terms = termsOf(p, job);
  const days = dueDays(terms);
  const termId = await termsFor(c, terms, days);
  let dueDate = "";
  if (txnDate && days !== null) {
    const d = new Date(txnDate + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    dueDate = d.toISOString().slice(0, 10);
  }
  // With the write-up already on the labor line (their style), the memo doesn't repeat it.
  const onLabor = !!p.workOnLabor;
  const memo = [job.po ? `PO ${job.po}` : "", job.unit && !onLabor ? `Unit ${job.unit}` : "", job.vehicle ? String(job.vehicle) : "", job.work && !onLabor ? String(job.work) : ""]
    .filter(Boolean).join(" · ").slice(0, 1000);
  const body: Record<string, unknown> = {
    CustomerRef: { value: customerId },
    Line,
    ...(txnDate ? { TxnDate: txnDate } : {}),
    ...(termId ? { SalesTermRef: { value: termId } } : {}),
    ...(dueDate ? { DueDate: dueDate } : {}),
    ...(inv.number ? { DocNumber: String(inv.number).slice(0, 21) } : {}),
    ...(memo ? { CustomerMemo: { value: memo } } : {}),
    PrivateNote: `Created by QuickTurn (invoice ${inv.id})`,
    ...(txnTax ? { TxnTaxDetail: txnTax } : {}),
  };

  let saved;
  if (prior && prior.realm_id === c.realm_id) {
    // Already in QuickBooks: update it in place rather than making a duplicate.
    const cur = await qbo(c, "GET", `invoice/${prior.qbo_id}`);
    saved = await qbo(c, "POST", "invoice", { ...body, Id: prior.qbo_id, SyncToken: cur.Invoice.SyncToken, sparse: false });
  } else {
    saved = await qbo(c, "POST", "invoice", body);
  }
  const q = saved.Invoice;
  await dbWrite("POST", "qbo_invoice_sync?on_conflict=invoice_id", {
    invoice_id: inv.id, mechanic_id: mech.id, realm_id: c.realm_id, qbo_id: q.Id, qbo_doc: q.DocNumber ?? null,
    qbo_total: q.TotalAmt, our_total: totals.total, synced_at: new Date().toISOString(),
  }, "resolution=merge-duplicates,return=minimal");
  return {
    qboId: q.Id, docNumber: q.DocNumber, qboTotal: q.TotalAmt, ourTotal: totals.total,
    totalsMatch: Math.abs(Number(q.TotalAmt) - totals.total) < 0.01, updated: !!prior,
    qboSalesTaxOn: usesSalesTax, qboTax: q.TxnTaxDetail?.TotalTax ?? 0, ourTax: totals.tax,
    qboTaxPercent: q.TxnTaxDetail?.TaxLine?.[0]?.TaxLineDetail?.TaxPercent ?? null, ourTaxPercent: num(p.partsTax),
    dueDate: q.DueDate ?? null, ...(taxNote ? { taxNote } : {}),
  };
}

// ---------- routes ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const route = url.pathname.split("/").filter(Boolean).pop();

  try {
    if (!secret("QBO_CLIENT_ID") || !secret("QBO_CLIENT_SECRET")) {
      return req.method === "GET" ? redirect(`${SITE}/quickbooks/connected/?error=setup`)
        : json({ error: "QuickBooks isn't set up yet (QBO_CLIENT_ID / QBO_CLIENT_SECRET missing)." }, 500);
    }

    // Mechanic opens their connect link.
    if (req.method === "GET" && route === "start") {
      const s = url.searchParams.get("s") ?? "";
      const row = (await dbGet(`qbo_oauth_states?state=eq.${encodeURIComponent(s)}&select=*`))[0];
      if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) return redirect(`${SITE}/quickbooks/connected/?error=link`);
      const ep = await endpoints(qboEnv());
      const auth = new URL(ep.authorization_endpoint);
      auth.search = new URLSearchParams({ client_id: secret("QBO_CLIENT_ID"), response_type: "code", scope: SCOPE, redirect_uri: REDIRECT_URI, state: s }).toString();
      return redirect(auth.toString());
    }

    // Intuit sends the mechanic back.
    if (req.method === "GET" && route === "callback") {
      const s = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code") ?? "";
      const realmId = url.searchParams.get("realmId") ?? "";
      if (url.searchParams.get("error")) return redirect(`${SITE}/quickbooks/connected/?error=denied`);
      // CSRF: the state must be one we issued, unused and unexpired.
      const row = (await dbGet(`qbo_oauth_states?state=eq.${encodeURIComponent(s)}&select=*`))[0];
      if (!row || row.used_at || Date.parse(row.expires_at) < Date.now() || !code || !realmId) {
        console.error("QBO callback rejected", JSON.stringify({ stateFound: !!row, used: !!row?.used_at, hasCode: !!code, hasRealm: !!realmId }));
        return redirect(`${SITE}/quickbooks/connected/?error=link`);
      }
      await dbWrite("PATCH", `qbo_oauth_states?state=eq.${encodeURIComponent(s)}`, { used_at: new Date().toISOString() });
      const env = qboEnv();
      const t = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI });
      if (!t.ok) {
        console.error("QBO token exchange failed", t.status, JSON.stringify(t.body).slice(0, 300), "intuit_tid", t.tid);
        return redirect(`${SITE}/quickbooks/connected/?error=token`);
      }
      const conn = {
        mechanic_id: row.mechanic_id, realm_id: realmId, env,
        access_token: t.body.access_token, refresh_token: t.body.refresh_token,
        access_expires_at: expiresAt(t.body.expires_in), refresh_expires_at: expiresAt(t.body.x_refresh_token_expires_in ?? 8640000),
        needs_reconnect: false, connected_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      await dbWrite("POST", "qbo_connections?on_conflict=mechanic_id", conn, "resolution=merge-duplicates,return=minimal");
      try {
        const info = await qbo({ ...conn } as unknown as Record<string, string>, "GET", `companyinfo/${realmId}`);
        await dbWrite("PATCH", `qbo_connections?mechanic_id=eq.${encodeURIComponent(row.mechanic_id)}`, { company_name: info?.CompanyInfo?.CompanyName ?? null });
      } catch (_) { /* the name is a nicety */ }
      // Their customer list, so the very first invoice can use their spelling. A failure here is
      // not a failed connection: the app refreshes the list again when it finds it missing.
      try {
        await syncCustomers({ ...conn } as unknown as Record<string, string>, row.mechanic_id);
      } catch (e) { console.error("Customer list not pulled on connect", e); }
      return redirect(`${SITE}/quickbooks/connected/`);
    }

    if (req.method !== "POST") return json({ error: "Not found." }, 404);
    const user = await teamUser(req);
    if (!user) return json({ error: "Please sign in to QuickTurn first." }, 401);
    const body = await req.json().catch(() => ({}));

    if (body.action === "link") {
      const mechanicId = String(body.mechanicId ?? "");
      const m = (await dbGet(`mechanics?id=eq.${encodeURIComponent(mechanicId)}&select=id`))[0];
      if (!m) return json({ error: "Unknown mechanic." }, 404);
      const bytes = crypto.getRandomValues(new Uint8Array(24));
      const state = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      await dbWrite("POST", "qbo_oauth_states", { state, mechanic_id: mechanicId, created_by: user.id });
      return json({ url: `${SUPA}/functions/v1/quickbooks/start?s=${state}`, expiresInDays: 7 });
    }

    if (body.action === "status") {
      const rows = await dbGet("qbo_connections?select=mechanic_id,realm_id,env,company_name,needs_reconnect,connected_at,refresh_expires_at,customers_synced_at");
      return json({ env: qboEnv(), connections: rows });
    }

    if (body.action === "invoice") {
      try {
        return json({ ok: true, ...(await pushInvoice(String(body.invoiceId ?? ""))) });
      } catch (e) {
        if (e instanceof ReconnectNeeded) return json({ error: e.message, reconnect: true }, 409);
        if (e instanceof NeedsFix) return json({ error: e.message }, 422);
        throw e;
      }
    }

    // Pull (or refresh) this mechanic's customer list from QuickBooks into qbo_customers.
    if (body.action === "customers") {
      try {
        const mechanicId = String(body.mechanicId ?? "");
        const c = await liveConnection(mechanicId);
        return json({ ok: true, ...(await syncCustomers(c, mechanicId)) });
      } catch (e) {
        if (e instanceof ReconnectNeeded) return json({ error: e.message, reconnect: true }, 409);
        if (e instanceof NeedsFix) return json({ error: e.message }, 422);
        throw e;
      }
    }

    // Read-only: the highest invoice number already in this mechanic's QuickBooks.
    if (body.action === "numbers") {
      try {
        const c = await liveConnection(String(body.mechanicId ?? ""));
        return json({ ok: true, ...(await highestInvoiceNumber(c)) });
      } catch (e) {
        if (e instanceof ReconnectNeeded) return json({ error: e.message, reconnect: true }, 409);
        if (e instanceof NeedsFix) return json({ error: e.message }, 422);
        throw e;
      }
    }

    // Read-only: what QuickBooks holds for one invoice next to what QuickTurn worked out, plus the
    // company's tax setup. For checking a sync by eye; changes nothing on either side.
    if (body.action === "inspect") {
      try {
        const invoiceId = String(body.invoiceId ?? "");
        const inv = (await dbGet(`invoices?id=eq.${encodeURIComponent(invoiceId)}&select=*`))[0];
        if (!inv) throw new NeedsFix("Invoice not found.");
        const mech = (await dbGet(`mechanics?id=eq.${encodeURIComponent(inv.mechanic_id)}&select=id,data`))[0];
        const c = await liveConnection(inv.mechanic_id);
        const sync = (await dbGet(`qbo_invoice_sync?invoice_id=eq.${encodeURIComponent(invoiceId)}&select=*`))[0];
        const job = inv.data?.job ?? inv.data ?? {};
        const ours = calc(mech?.data ?? {}, job);
        const prefs = await qbo(c, "GET", "preferences");
        const codes = (await query(c, "select * from TaxCode"))?.QueryResponse?.TaxCode ?? [];
        const rates = (await query(c, "select * from TaxRate"))?.QueryResponse?.TaxRate ?? [];
        // The synced invoice may since have been deleted in QuickBooks; still show the rest.
        const theirs = sync?.qbo_id ? (await qbo(c, "GET", `invoice/${sync.qbo_id}`).catch(() => null))?.Invoice ?? null : null;
        // Optional: one of the mechanic's own invoices (by its number in QuickBooks), to compare
        // how they lay an invoice out with how QuickTurn's arrives. Still read-only.
        const docNumber = String(body.compareDocNumber ?? "").replace(/'/g, "");
        const own = docNumber
          ? (await query(c, `select * from Invoice where DocNumber = '${docNumber}'`))?.QueryResponse?.Invoice?.[0] ?? null
          : null;
        return json({ ok: true, taxPrefs: prefs?.Preferences?.TaxPrefs, salesPrefs: prefs?.Preferences?.SalesFormsPrefs,
          partsTax: mech?.data?.partsTax, ours, theirs, own, codes, rates });
      } catch (e) {
        if (e instanceof ReconnectNeeded) return json({ error: e.message, reconnect: true }, 409);
        if (e instanceof NeedsFix) return json({ error: e.message }, 422);
        throw e;
      }
    }

    if (body.action === "disconnect") {
      const mechanicId = String(body.mechanicId ?? "");
      const c = (await dbGet(`qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}&select=*`))[0];
      if (c) {
        const ep = await endpoints(c.env);
        const r = await fetch(ep.revocation_endpoint, {
          method: "POST",
          headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ token: c.refresh_token }),
        });
        if (!r.ok) console.error("QBO revoke failed", r.status, "intuit_tid", r.headers.get("intuit_tid"));
        await fetch(`${SUPA}/rest/v1/qbo_connections?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, { method: "DELETE", headers: db });
        await fetch(`${SUPA}/rest/v1/qbo_customers?mechanic_id=eq.${encodeURIComponent(mechanicId)}`, { method: "DELETE", headers: db });
      }
      return json({ ok: true, disconnected: !!c });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error("quickbooks function error", e);
    const msg = e instanceof Error ? e.message : "Something went wrong with QuickBooks.";
    return req.method === "GET" ? redirect(`${SITE}/quickbooks/connected/?error=server`) : json({ error: msg }, 500);
  }
});
