/**
 * The rep dialer's rules: what an outcome saves, which leads are in which queue, and what the
 * calendar event and the "new interested lead" alert say.
 *
 * Pure on purpose -- no network, no clock (every function is handed `today`), no Deno. The
 * sales-dialer function imports it, and `npm test` imports it too, which is the only way these
 * rules get tested at all: the npm suite cannot run the Edge Function itself.
 *
 * These are the rules Danny's original dialer page used, ported rule for rule. Where a rule here
 * differs from that page it says so, with the reason.
 *
 * The browser keeps its own copy of the outcome list in `sell/js/core.js` (the deploy cannot
 * import across from `supabase/`, see the header of required.js). `sell/js/sell.test.mjs` checks that
 * the two lists agree, so change one and the suite names the other.
 */

/** Every lead status a follow-up can be due on. */
export const FOLLOW_UP_STATUSES = ['No answer', 'Left voicemail', 'Call back', 'Interested'];

/** The status a lead nobody has called yet carries in the Call Tracker. */
export const NOT_CALLED = 'Not called yet';

/**
 * The outcome buttons, in the order the screen shows them.
 *
 * `days` is the automatic follow-up when the rep picks no date. `clear` is set on the outcomes
 * where the lead is finished, one way or another, so an old follow-up date must not keep it in the
 * Follow-ups queue. Wrong number saves as Do not contact with the reason in the note, because the
 * Call Tracker has no Wrong number status and should not grow one: either way, nobody calls it.
 */
export const OUTCOMES = [
  { key: 'No answer', status: 'No answer', days: 2 },
  { key: 'Left voicemail', status: 'Left voicemail', days: 2 },
  { key: 'Call back', status: 'Call back', days: 1 },
  { key: 'Interested', status: 'Interested', days: 1, alert: true },
  { key: 'Setting up', status: 'Setting up', clear: true, alert: true },
  { key: 'Not interested', status: 'Not interested', clear: true, noCalendar: true },
  { key: 'Do not contact', status: 'Do not contact', clear: true, noCalendar: true },
  { key: 'Wrong number', status: 'Do not contact', note: 'Wrong number', clear: true, noCalendar: true },
];

export const outcomeFor = (key) => OUTCOMES.find((o) => o.key === key) || null;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const isYmd = (s) => typeof s === 'string' && YMD.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
export const isTime = (s) => typeof s === 'string' && HM.test(s);

/** YYYY-MM-DD plus n days, by the calendar. Done in UTC so no daylight-saving hour moves it. */
export function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "Dec 31" from YYYY-MM-DD. The stamp on each line added to Call Notes. */
export function shortDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** "3:30 PM" from 15:30. */
export function time12(hm) {
  const [h, m] = String(hm).split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** (801) 555-1234 from whatever was typed into Notion. Anything that is not ten digits stays as it was. */
export function fmtPhone(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || '');
}

/** Digits (and a leading +) for a tel: link. */
export const telDigits = (p) => String(p || '').replace(/[^\d+]/g, '');

/**
 * Everything one Save & next writes, worked out before anything is written.
 *
 * `input` is what the rep sent: outcome key, notes, and an optional follow-up date and time.
 * `lead` is the lead as Notion holds it right now (read fresh, not from the cache, so a note
 * Danny typed into Notion a minute ago is kept rather than overwritten).
 *
 * Returns `{ error }` for input that cannot be saved, so the function can refuse it with a reason
 * instead of writing half of it.
 */
export function planSave({ input, lead, today, rep }) {
  const o = outcomeFor(input && input.outcome);
  if (!o) return { error: 'Pick how the call went.' };
  if (!isYmd(today)) return { error: 'No date to save against.' };

  const picked = input.followUp ? String(input.followUp) : '';
  if (picked && !isYmd(picked)) return { error: 'That follow-up date is not a real date.' };
  if (picked && picked < today) return { error: 'That follow-up date has already passed. Pick today or later.' };
  const time = input.followUpTime ? String(input.followUpTime) : '';
  if (time && !isTime(time)) return { error: 'That follow-up time is not a real time.' };
  if (time && !picked) return { error: 'Pick a follow-up date to go with the time.' };

  // A rep typing into the notes box is the reason they called; keep it, but within reason. The
  // Call Tracker cell is the whole history of the lead, and one runaway paste should not push the
  // rest of it out.
  const typed = String(input.notes || '').replace(/\s+$/g, '').slice(0, 1500).trim();
  const note = [o.note, typed].filter(Boolean).join(' – ');

  // The rep's name is on the line, which Danny's own page did not need: it only ever had one
  // caller. With two reps on a lead's history, "Dec 31: No answer" no longer says who tried.
  const who = rep ? ` · ${rep}` : '';
  // The outcome's own note ("Wrong number") is already the outcome's name, so the line carries
  // only what the rep typed after it -- Danny's page wrote "Wrong number – Wrong number".
  const lineNote = o.note === o.key ? typed : note;
  const line = `${shortDate(today)}${who}: ${o.key}${lineNote ? ' – ' + lineNote : ''}`;
  const before = String((lead && lead.notes) || '').replace(/\s+$/g, '');
  const notes = before ? before + '\n' + line : line;

  // The date picked always wins, as on Danny's page -- including on a finished outcome, where a
  // rep who bothered to pick a date meant it (a "Setting up" call booked for Tuesday).
  const followUp = picked || (o.days ? addDays(today, o.days) : null);
  const clearFollowUp = !followUp && !!o.clear;

  return {
    outcome: o.key,
    status: o.status,
    note,
    line,
    notes,
    lastCalled: today,
    followUp,
    clearFollowUp,
    followUpTime: time || null,
    // Only a date the rep chose goes on the calendar. An automatic two-day nudge would fill the
    // calendar with every unanswered call, which buries the real appointments.
    calendar: !!picked && !o.noCalendar,
    alert: !!o.alert,
  };
}

/** True when a lead belongs in the New queue. */
export function isNew(lead) {
  const s = String(lead.status || '').trim();
  return (s === '' || s === NOT_CALLED) && !!String(lead.phone || '').trim();
}

/** True when a lead is due a follow-up call today. */
export function isDue(lead, today) {
  if (!FOLLOW_UP_STATUSES.includes(lead.status)) return false;
  if (!String(lead.phone || '').trim()) return false;
  if (!lead.followUp || lead.followUp.slice(0, 10) > today) return false;
  // Already called today: they are not due again until whatever date that call set.
  if (lead.lastCalled && lead.lastCalled.slice(0, 10) >= today) return false;
  return true;
}

const byText = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { sensitivity: 'base' });

/** New: "Best first call" first, then mobile shops, then by state and business name. */
export function sortNew(leads) {
  return [...leads].sort((a, b) =>
    (b.best ? 1 : 0) - (a.best ? 1 : 0)
    || (b.mobile ? 1 : 0) - (a.mobile ? 1 : 0)
    || byText(a.state, b.state)
    || byText(a.business, b.business));
}

/** Follow-ups: the most overdue first, so nobody waits longest because of the alphabet. */
export function sortDue(leads) {
  return [...leads].sort((a, b) => byText(a.followUp, b.followUp) || byText(a.business, b.business));
}

/** Both queues from one rep's cached leads. */
export function queues(leads, today) {
  return {
    new: sortNew(leads.filter(isNew)),
    followUps: sortDue(leads.filter((l) => isDue(l, today))),
  };
}

/**
 * The Google Calendar event for a follow-up the rep picked.
 *
 * Title and description are the same as Danny's page made them. No attendees, ever: an attendee
 * is an invitation, and the mechanic getting a calendar invite from a cold call is the opposite of
 * what this is for. A time makes a 15-minute slot; no time makes an all-day reminder.
 */
export function calendarEvent({ lead, plan, tz, rep }) {
  const owner = String(lead.owner || '').trim();
  const lines = [
    `Business: ${lead.business || ''}`,
    `Owner: ${owner || '(not listed)'}`,
    `Phone: ${fmtPhone(lead.phone)}`,
    `Status: ${plan.status}`,
    rep ? `Rep: ${rep}` : '',
    plan.note ? `Notes: ${plan.note}` : '',
    // The notes as they were before this call, so the event reads without opening Notion.
    lead.notes ? `\nEarlier notes:\n${lead.notes}` : '',
    lead.url ? `\nLead: ${lead.url}` : '',
  ].filter(Boolean);

  const date = plan.followUp;
  let start; let end;
  if (plan.followUpTime) {
    const [h, m] = plan.followUpTime.split(':').map(Number);
    const endMin = h * 60 + m + 15;
    const endDate = endMin >= 1440 ? addDays(date, 1) : date;
    const pad = (n) => String(n).padStart(2, '0');
    start = { dateTime: `${date}T${plan.followUpTime}:00`, timeZone: tz };
    end = { dateTime: `${endDate}T${pad(Math.floor(endMin / 60) % 24)}:${pad(endMin % 60)}:00`, timeZone: tz };
  } else {
    // Google's all-day end date is exclusive: a one-day event ends the day after.
    start = { date };
    end = { date: addDays(date, 1) };
  }

  return {
    summary: `Call back: ${lead.business || 'lead'}${owner ? ` (${owner})` : ''} · ${fmtPhone(lead.phone)}`,
    description: lines.join('\n'),
    start,
    end,
    // A reminder, not a meeting. There is deliberately no `attendees` key at all: a service
    // account cannot add guests to a Gmail calendar anyway, and the insert also sends
    // sendUpdates=none, so nobody outside QuickTurn is ever sent anything.
    reminders: { useDefault: true },
  };
}

/**
 * The text Danny gets when a lead turns Interested or Setting up.
 *
 * Plain text and no link, on purpose: it goes out through the same A2P-registered Twilio line as
 * everything else, and that registration says no links. The phone number is what Danny acts on.
 */
export function alertText({ lead, plan, rep }) {
  const owner = String(lead.owner || '').trim();
  const place = [lead.city, lead.state].filter(Boolean).join(', ');
  return [
    `QuickTurn lead: ${plan.status}${rep ? ` (from ${rep})` : ''}`,
    `${lead.business || '(no name)'}${place ? ' – ' + place : ''}`,
    `Owner: ${owner || 'not listed'}`,
    `Phone: ${fmtPhone(lead.phone)}`,
    plan.followUp ? `Follow up: ${shortDate(plan.followUp)}${plan.followUpTime ? ' at ' + time12(plan.followUpTime) : ''}` : '',
    plan.note ? `Notes: ${plan.note}` : '',
  ].filter(Boolean).join('\n').slice(0, 1400);
}

/** What one rep earns per mechanic who has made their first payment. */
export const COMMISSION_PER_MECHANIC = 50;
