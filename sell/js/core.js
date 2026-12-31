/**
 * The dialer's pure helpers: the outcome buttons, the built-in script, and formatting.
 *
 * No DOM, no network, no clock unless one is passed in -- so the tests can run all of it. The save
 * rules themselves live on the server (supabase/functions/_shared/sales-rules.js), because the
 * server is what has to enforce them; this side only needs the buttons and the words.
 */

/**
 * The outcome buttons, in screen order. Keys must match sales-rules.js's OUTCOMES exactly -- the
 * server looks the outcome up by this text. sell.test.mjs checks the two lists agree.
 *
 * `kind` colours the button: good for the outcomes Danny wants to hear about, bad for the ones
 * that end the lead.
 */
export const OUTCOMES = [
  { key: 'No answer' },
  { key: 'Left voicemail' },
  { key: 'Call back' },
  { key: 'Interested', kind: 'good' },
  { key: 'Setting up', kind: 'good' },
  { key: 'Not interested', kind: 'bad' },
  { key: 'Do not contact', kind: 'bad' },
  { key: 'Wrong number', kind: 'bad' },
];

/**
 * The script built into the page: the eight steps and the objections from Danny's dialer,
 * word for word. Used until an admin saves their own version from the Script screen, and what
 * "Reset to the built-in script" goes back to.
 *
 * `{rep}` becomes the signed-in rep's name, because the opener is someone introducing themselves
 * and Trevor saying "my name's Danny" is the wrong start to a call.
 */
export const DEFAULT_SCRIPT = {
  steps: [
    { title: 'Opener', say: '"Hey [name], my name\'s {rep}. My buddy\'s dad is a diesel mechanic, and we\'ve seen how much time he loses doing invoices by hand. So I\'m curious, how are you handling yours?"', tip: 'Stop talking and let him answer.' },
    { title: 'Find the pain', say: '"How long does that usually take you?"', tip: 'Let him answer. Remember what he says so you can use it later.' },
    { title: 'Pitch', say: '"Yeah, I bet, it can be pretty tedious. That\'s exactly why I\'m calling. We built an app called QuickTurn that does your invoices for you. When you finish a job, you just open it on your phone and tell it what you did, like you\'re telling a buddy. In seconds you\'ve got an invoice ready to send, and it goes right into QuickBooks."', tip: '' },
    { title: 'Ask', say: '"We\'re letting guys try it free for the first month. Would you be opposed to trying it out for a couple weeks and seeing if it saves you some time?"', tip: 'Stop talking. Here, "no" usually means yes. If you can\'t tell what he means, use Not interested in Objections.' },
    { title: 'Close', say: '"I just need to schedule a quick 3 minute call to get that set up. Do afternoons or evenings work better for you?"', tip: 'Let him pick one.', isClose: true },
    { title: 'Try for right now', say: '"Orrrr, I have a few minutes right now. Any reason we can\'t just bang this out real fast?"', tip: 'If he\'s in, set him up while he\'s on the phone. If he can\'t, keep going.' },
    { title: 'Book it for later today', say: '"No problem at all. What time later today works for you?"', tip: 'If today doesn\'t work: "Ok, does tomorrow afternoon or evening work better?"' },
    { title: 'Lock it in', say: '"Perfect, I\'ll call you then. It\'ll only take 3 minutes. Is this the best number for you?"', tip: 'Write the time down before you hang up. Put the date and time below, pick Call back, then tap Save & next.' },
  ],
  objections: [
    { q: 'I\'m busy', say: '"No problem. Is after 5 better, or tomorrow morning?"', tip: 'Write down the time he picks, then: "Perfect, I\'ll call you then. It\'ll only take 3 minutes."', close: false, branches: [] },
    { q: 'I already have a system', say: '"Sweet! You\'re ahead of most people in the space, haha! This isn\'t meant to totally replace what you have. It works alongside it and makes your job easier. Try it out for free. If you love it, great. If not, no harm, no foul!"', tip: '', close: true, branches: [] },
    { q: 'What\'s it cost?', say: '"First month\'s free, then it\'s $____ a month."', tip: 'Fill in the price once it\'s decided.', close: true, branches: [] },
    { q: 'Who else uses it?', say: '"We have a few people using it and loving it out here in Utah!"', tip: 'Only use this once it\'s true, and have a real town or shop ready. Until then: "We\'re just getting started, so you\'d be one of the first. You\'d get a real say in how it works."', close: true, branches: [] },
    {
      q: 'Not interested', say: '"Is that because you already have a system that works, or you just don\'t want to go through the hassle of learning a new one?"', tip: '', close: false,
      branches: [
        { q: 'He already has a system', say: '"Sweet! You\'re ahead of most people in the space, haha! This isn\'t meant to totally replace what you have. It works alongside it and makes your job easier. Try it out for free. If you love it, great. If not, no harm, no foul!"', tip: '', close: true },
        { q: 'He doesn\'t want to learn a new one', say: '"Man, I totally get it, haha! We kept that in mind as we were building this. If you can send a text on your phone, then you can use this!"', tip: '', close: true },
        { q: 'Still a no', say: '"No worries, thanks for your time. Have a good one!"', tip: 'Mark him Do not contact below.', close: false },
      ],
    },
    { q: 'Just send me some info', say: '"For sure, I\'ll text it to you. Honestly though, it makes way more sense when you see it work. It takes 3 minutes."', tip: '', close: true, branches: [] },
    { q: 'My wife or assistant does the invoices', say: '"Perfect, this\'ll save them a ton of time. Would it be better to get you both on for 3 minutes?"', tip: 'Let him answer, then go to the close.', close: true, branches: [] },
    { q: 'What if it gets something wrong?', say: '"Good question. We\'ve taught our system pretty much everything there is to know about the space, so it\'s almost always accurate. And you look over every invoice before it goes out, so nothing gets sent without you."', tip: '', close: true, branches: [] },
    { q: 'I don\'t use QuickBooks', say: '"No problem, you don\'t need it. You still get the invoice ready to send. We\'re also integrating with almost every other system in the space."', tip: 'Ask what he uses and write it in the notes.', close: true, branches: [] },
    { q: 'I only do a few invoices a week', say: '"Then it\'s super easy to try. Do you ever forget to bill for a part or an extra hour?"', tip: 'Let him answer, then go to the close.', close: true, branches: [] },
    { q: 'Do I need a card? What\'s the catch?', say: '"No catch. You try it free for a month, and if you don\'t love it, you\'re done."', tip: '', close: true, branches: [] },
    { q: 'Is this AI? I don\'t trust that stuff', say: '"Yeah, it uses AI to write up what you say. You\'re still the one who checks it and sends it."', tip: '', close: true, branches: [] },
  ],
};

/** A deep copy, so editing the script on screen never edits the built-in one. */
export const cloneScript = (s) => JSON.parse(JSON.stringify(s || DEFAULT_SCRIPT));

/** Put the rep's name into the script's `{rep}` placeholders. */
export const fillRep = (text, name) => String(text || '').replace(/\{rep\}/g, name || 'Danny');

/** (801) 555-1234 from whatever was typed into Notion. Matches sales-rules.js's fmtPhone. */
export function fmtPhone(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || '');
}

/** The tel: link. Digits and a leading plus only, so nothing typed into Notion reaches the dialer app. */
export const telHref = (p) => 'tel:' + String(p || '')
  // An extension is not part of the number to dial: "801-555-1234 x12" must not become 801555123412.
  .split(/\s*(?:x|ext\.?|extension)\s*\d/i)[0]
  .replace(/[^\d+]/g, '');

/** "Dec 31" from YYYY-MM-DD, without the time zone moving it a day. */
export function shortDate(ymd) {
  if (!ymd) return '';
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return String(ymd);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** "3:30 PM" from 15:30. */
export function shortTime(hm) {
  if (!hm) return '';
  const [h, m] = hm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Today on this phone, as YYYY-MM-DD. Local, not UTC: after 5pm Mountain UTC is already tomorrow. */
export function localYmd(at = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** The line under a lead's name: last called, follow-up, and the notes so far. */
export function history(lead) {
  const bits = [];
  if (lead.lastCalled) bits.push('Last called ' + shortDate(lead.lastCalled));
  if (lead.followUp) bits.push('Follow-up ' + shortDate(lead.followUp));
  const head = bits.join(' · ');
  const notes = String(lead.notes || '').trim();
  return [head, notes].filter(Boolean).join('\n');
}

/**
 * What the rep is told after Save & next, in one line.
 *
 * Says exactly what landed, including what did not: a follow-up that never reached the calendar
 * has to be added by hand, and the rep will only do that if the screen says so.
 */
export function savedMessage(res) {
  const s = res.saved || {};
  let msg = `Saved: ${s.business || 'lead'} → ${s.status}`;
  if (s.outcome === 'Wrong number') msg += ' (wrong number)';
  if (s.followUp) msg += `, follow up ${shortDate(s.followUp)}${s.followUpTime ? ' at ' + shortTime(s.followUpTime) : ''}`;
  const problems = [];
  if (res.calendar) {
    if (res.calendar.ok) msg += '. Added to Google Calendar';
    else problems.push(res.calendar.error);
  }
  if (res.alert) {
    if (res.alert.ok) msg += '. Danny has been told';
    else problems.push(res.alert.error);
  }
  return { text: msg + '.' + (problems.length ? ' ' + problems.join(' ') : ''), err: problems.length > 0 };
}

/**
 * Fold a fresh copy of a queue into the one on screen.
 *
 * The queue refreshes in the background every few minutes. Swapping the list outright would pull
 * the lead the rep is on the phone with out from under them, or jump them to a different one. So
 * the lead on screen stays where it is, leads already passed stay passed, and only what is ahead
 * of the rep takes the fresh order. Leads that left the queue (reassigned, called elsewhere)
 * drop out of what is ahead.
 *
 * Returns the new list and the index of the lead on screen in it.
 */
export function mergeQueue(list, idx, fresh) {
  const passed = list.slice(0, idx);
  const current = list[idx];
  const seen = new Set(passed.map((l) => l.pageId));
  if (current) seen.add(current.pageId);
  const ahead = fresh.filter((l) => !seen.has(l.pageId));
  // The lead on screen keeps its data from the fresh copy when it is there, so a note Danny added
  // in Notion shows up, but it never disappears mid-call.
  const now = current ? (fresh.find((l) => l.pageId === current.pageId) || current) : null;
  const merged = now ? [...passed, now, ...ahead] : [...passed, ...ahead];
  return { list: merged, idx: Math.min(idx, merged.length) };
}

/** A blank script step, objection or branch for the editor. */
export const blankStep = () => ({ title: '', say: '', tip: '', isClose: false });
export const blankObjection = () => ({ q: '', say: '', tip: '', close: true, branches: [] });
export const blankBranch = () => ({ q: '', say: '', tip: '', close: true });
