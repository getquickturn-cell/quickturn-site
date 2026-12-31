/**
 * Reading and writing Call Tracker rows in the Notion API's own shapes.
 *
 * Pure, like sales-rules.js, so `npm test` can check it: a wrong property shape here is a 400 from
 * Notion on every Save & next, and nothing else would catch it before a rep did.
 *
 * Property *types* are read from the data source's schema rather than assumed. The spec calls
 * Call Status a select, but Notion also has a "status" type that looks identical in the UI and
 * takes a different JSON key -- and somebody converting the column one afternoon would otherwise
 * break every save without a word. Reading the type means either works.
 */

/** The Call Tracker columns the dialer uses, by the name they have in Notion. */
export const FIELDS = {
  business: 'Business',
  owner: 'Owner',
  phone: 'Phone',
  city: 'City',
  state: 'State',
  email: 'Email',
  website: 'Website',
  status: 'Call Status',
  notes: 'Call Notes',
  lastCalled: 'Last Called',
  followUp: 'Follow-up date',
  assignedTo: 'Assigned To',
  best: 'Best first call',
  mobile: 'Mobile',
};

const plain = (rich) => (Array.isArray(rich) ? rich.map((r) => r.plain_text ?? r.text?.content ?? '').join('') : '');

/** A property value as plain text, whatever type it is. */
export function textOf(prop) {
  if (!prop || typeof prop !== 'object') return '';
  switch (prop.type) {
    case 'title': return plain(prop.title);
    case 'rich_text': return plain(prop.rich_text);
    case 'phone_number': return prop.phone_number || '';
    case 'email': return prop.email || '';
    case 'url': return prop.url || '';
    case 'select': return prop.select?.name || '';
    case 'status': return prop.status?.name || '';
    case 'multi_select': return (prop.multi_select || []).map((s) => s.name).join(', ');
    case 'date': return prop.date?.start || '';
    case 'checkbox': return prop.checkbox ? 'true' : '';
    case 'number': return prop.number == null ? '' : String(prop.number);
    case 'formula': return prop.formula?.string ?? (prop.formula?.number == null ? '' : String(prop.formula.number));
    default: return '';
  }
}

const boolOf = (prop) => (prop?.type === 'checkbox' ? !!prop.checkbox : /^(true|yes|__yes__)$/i.test(textOf(prop)));
const dateOf = (prop) => (textOf(prop) || '').slice(0, 10) || null;

/** Only http(s) links reach the screen; a `javascript:` URL typed into Notion stays text. */
const safeUrl = (u) => {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  // People type "smithdiesel.com" into a URL column all the time.
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s)) return 'https://' + s;
  return '';
};

/** One Notion page as the lead object the dialer works with. */
export function leadFromPage(page) {
  const p = page?.properties || {};
  const f = FIELDS;
  return {
    pageId: page.id,
    url: page.url || '',
    business: textOf(p[f.business]).trim(),
    owner: textOf(p[f.owner]).trim(),
    phone: textOf(p[f.phone]).trim(),
    city: textOf(p[f.city]).trim(),
    state: textOf(p[f.state]).trim(),
    email: textOf(p[f.email]).trim(),
    website: safeUrl(textOf(p[f.website])),
    status: textOf(p[f.status]).trim(),
    notes: textOf(p[f.notes]),
    lastCalled: dateOf(p[f.lastCalled]),
    followUp: dateOf(p[f.followUp]),
    assignedTo: textOf(p[f.assignedTo]).trim(),
    best: boolOf(p[f.best]),
    mobile: boolOf(p[f.mobile]),
    editedAt: page.last_edited_time || null,
  };
}

/**
 * Notion caps one text object at 2,000 characters and a rich_text value at 100 of them.
 *
 * Call Notes grows by a line every call, so a lead worked for months passes 2,000 characters --
 * and a single text object over the cap is a 400 that fails the whole save. Split it instead. If
 * it ever passes the 100-object ceiling (200,000 characters) the oldest lines go, never the newest.
 */
export const RICH_TEXT_CHUNK = 2000;
export const RICH_TEXT_MAX = 100;

export function richText(text) {
  let s = String(text || '');
  const cap = RICH_TEXT_CHUNK * RICH_TEXT_MAX;
  if (s.length > cap) s = s.slice(s.length - cap);
  const out = [];
  for (let i = 0; i < s.length; i += RICH_TEXT_CHUNK) {
    out.push({ type: 'text', text: { content: s.slice(i, i + RICH_TEXT_CHUNK) } });
  }
  return out;
}

/** A choice value in whichever key its column's type uses. */
function choice(type, name) {
  if (type === 'status') return { status: name ? { name } : null };
  if (type === 'multi_select') return { multi_select: name ? [{ name }] : [] };
  if (type === 'rich_text') return { rich_text: richText(name) };
  return { select: name ? { name } : null };
}

/**
 * The property patch for one Save & next.
 *
 * `types` maps a column name to its Notion type, from the data source schema. A date column
 * that turns out to be text is written as text rather than failing the save outright.
 */
export function savePatch(plan, types) {
  const f = FIELDS;
  const t = (name, fallback) => types?.[name] || fallback;
  const date = (name, value) => (t(name, 'date') === 'date'
    ? { date: value ? { start: value } : null }
    : { rich_text: richText(value || '') });

  const props = {
    [f.status]: choice(t(f.status, 'select'), plan.status),
    [f.lastCalled]: date(f.lastCalled, plan.lastCalled),
    [f.notes]: t(f.notes, 'rich_text') === 'title' ? { title: richText(plan.notes) } : { rich_text: richText(plan.notes) },
  };
  if (plan.followUp) props[f.followUp] = date(f.followUp, plan.followUp);
  else if (plan.clearFollowUp) props[f.followUp] = date(f.followUp, null);
  return props;
}

/** The patch that hands a lead to a rep (or takes it back, with an empty name). */
export function assignPatch(name, types) {
  return { [FIELDS.assignedTo]: choice(types?.[FIELDS.assignedTo] || 'select', name) };
}

/**
 * A filter on a choice column, in whichever form its type takes.
 *
 * Notion filters a status column under `status` and a select under `select`; the wrong one is a
 * validation error rather than an empty result.
 */
export function choiceFilter(name, type, cond) {
  const key = ['status', 'multi_select', 'rich_text'].includes(type) ? type : 'select';
  // A multi_select uses "contains" where a select uses "equals".
  if (key === 'multi_select' && cond.equals !== undefined) return { property: name, multi_select: { contains: cond.equals } };
  return { property: name, [key]: cond };
}

/** Every option a select or status column offers, from the schema. */
export function optionsOf(schemaProp) {
  if (!schemaProp) return [];
  const body = schemaProp[schemaProp.type] || {};
  return (body.options || []).map((o) => o.name).filter(Boolean);
}

/** { columnName: type } from a data source's schema. */
export function typesOf(schema) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, prop] of Object.entries(schema?.properties || {})) out[name] = prop.type;
  return out;
}
