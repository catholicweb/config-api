/**
 * Capacity limits of event registrations (pure helpers, companion of registration.js).
 *
 * An event (config.calendar.events.list[]) may carry, besides its sign-up questions:
 *   - registrationMax : maximum number of PEOPLE (empty = no limit, 0 = closed)
 *   - registrationEnd : last day (YYYY-MM-DD, Spain time) on which people can still sign up
 *   - on a "choice" question, a limit after an option: `Label;45`
 *
 * Option limits work like a switch/case: a limit closes the group made of the options
 * above it that have no limit yet, plus the option itself.
 *
 *     yes, from stop A        -> group 1: A + B together, at most 45 people
 *     yes, from stop B;45
 *     no, I go by car;30      -> group 2: at most 30 people
 *     Size M;45               -> a group of one: at most 45 people
 *
 * Options after the last limit (no `;N` below them) are unlimited. The limit counts people
 * (the "number of people" of each registration), not registrations. The same parser exists
 * in web-template (calendar-core.js): keep them identical.
 */

// "Size M;45" -> { label: 'Size M', limit: 45 }; "Size M" -> { label: 'Size M', limit: null }.
export function parseOption(line) {
  const s = String(line ?? '').trim();
  const m = s.match(/^(.*\S)\s*;\s*(\d{1,6})$/);
  return m ? { label: m[1].trim(), limit: Number(m[2]) } : { label: s, limit: null };
}

// The editor's "options" text (one per line) -> [{ label, limit }], blank lines dropped.
export function parseOptions(text) {
  return String(text ?? '')
    .split('\n')
    .map(parseOption)
    .filter((o) => o.label);
}

// -> [{ labels: [...], limit }]: see the header comment. Trailing options without a limit are left out.
export function optionGroups(options) {
  const groups = [];
  let acc = [];
  for (const o of options) {
    acc.push(o.label);
    if (o.limit !== null) {
      groups.push({ labels: acc, limit: o.limit });
      acc = [];
    }
  }
  return groups;
}

const isEmptyOverride = (v) => v === '' || (Array.isArray(v) && (v.length === 0 || (v.length === 1 && v[0] === '')));

// The event as the site builds it: the type's defaults, overridden by the event's own
// non-empty fields (mirrors web-template calendar-core.js buildEvents). null when the key is not
// an event of the config (e.g. an event imported from a calendar, keyed by its page slug).
export function findEvent(cfg, key) {
  const list = cfg?.calendar?.events?.list;
  const evt = Array.isArray(list) ? list.find((e) => e && typeof e === 'object' && e.id === key) : null;
  if (!evt) return null;
  const type = String(evt.type || '').toLowerCase().trim();
  const t = (cfg?.['event-types']?.list ?? []).find((x) => String(x?.id || '').toLowerCase().trim() === type);
  const filtered = Object.fromEntries(Object.entries(evt).filter(([, v]) => !isEmptyOverride(v)));
  return { ...(t?.defaults || {}), ...filtered };
}

const FIELD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS = ['text', 'textarea', 'checkbox', 'choice'];

// "YYYY-MM-DD" (or "DD/MM/YYYY") -> "YYYY-MM-DD", or null.
function isoDay(v) {
  const s = String(v ?? '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/) || s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

// Today in Spain (the sites are Spanish parishes), as "YYYY-MM-DD".
export const madridToday = (now = Date.now()) =>
  new Date(now).toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });

/**
 * What limits the event has: { max, end, groups, limited, fields } or null when the event is not in the
 * config (then nothing is limited or required).
 *   max     number | null     maximum people (0 = closed)
 *   end     'YYYY-MM-DD' | null
 *   groups  [{ field, labels, limit }]   one per limit of a "choice" question
 *   limited Map(fieldId -> [all option labels])   the choice questions that have at least one limit
 *   fields  [{ id, label, kind }]   the extra questions of the form (all of them are required)
 */
export function registrationRules(cfg, key) {
  const e = findEvent(cfg, key);
  if (!e) return null;
  const raw = e.registrationMax;
  const n = raw === '' || raw == null ? NaN : Number(raw);
  const max = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
  const groups = [];
  const limited = new Map();
  for (const f of Array.isArray(e.customFields) ? e.customFields : []) {
    if (!f || f.kind !== 'choice' || !FIELD_ID.test(String(f.id ?? ''))) continue;
    const options = parseOptions(f.options);
    const fg = optionGroups(options);
    if (!fg.length) continue;
    limited.set(String(f.id), options.map((o) => o.label));
    for (const g of fg) groups.push({ field: String(f.id), labels: g.labels, limit: g.limit });
  }
  // The extra questions, as the form shows them (web-template calendar-core.js asCustomFields).
  const fields = (Array.isArray(e.customFields) ? e.customFields : [])
    .filter((f) => f && typeof f === 'object' && f.id && String(f.label ?? '').trim())
    .slice(0, 20)
    .map((f) => ({ id: String(f.id), label: String(f.label).trim(), kind: KINDS.includes(f.kind) ? f.kind : 'text' }));
  return { max, end: isoDay(e.registrationEnd), groups, limited, fields };
}

// 'ended' (past the end date), 'closed' (max people is 0) or null (open as far as dates go).
export function closedReason(rules, now = Date.now()) {
  if (!rules) return null;
  if (rules.max === 0) return 'closed';
  if (rules.end && madridToday(now) > rules.end) return 'ended';
  return null;
}

// Answers to limited choice questions -> { [fieldId]: label }. `extra` is the registration's
// [{ id, label, value }]; values are normalised (a stray ";45" is dropped) and only answers
// that are one of the question's options are kept.
export function chosenOptions(extra, rules) {
  const out = {};
  if (!rules) return out;
  for (const e of Array.isArray(extra) ? extra : []) {
    const labels = rules.limited.get(String(e?.id));
    if (!labels || typeof e.value !== 'string') continue;
    const label = parseOption(e.value).label;
    if (labels.includes(label)) out[String(e.id)] = label;
  }
  return out;
}

// Every extra question of the form is required: the label of the first one without an answer, or null.
// A text/choice answer must not be empty; a checkbox always has an answer (ticked or not).
export function missingRequired(extra, rules) {
  const list = Array.isArray(extra) ? extra : [];
  for (const f of rules?.fields ?? []) {
    const a = list.find((e) => String(e?.id) === f.id);
    const ok = f.kind === 'checkbox' ? typeof a?.value === 'boolean' : typeof a?.value === 'string' && a.value.trim() !== '';
    if (!ok) return f.label;
  }
  return null;
}

// Does a limited question carry an answer that is not one of its options?
export function hasUnknownOption(extra, rules) {
  if (!rules) return false;
  for (const e of Array.isArray(extra) ? extra : []) {
    const labels = rules.limited.get(String(e?.id));
    if (!labels || typeof e.value !== 'string' || !e.value) continue;
    if (!labels.includes(parseOption(e.value).label)) return true;
  }
  return false;
}

const sumSql = (cond) =>
  `(SELECT COALESCE(SUM(people), 0) FROM registrations WHERE site = ? AND event_key = ? AND id <> ? AND waitlist = 0${cond ? ` AND ${cond}` : ''})`;
const inGroup = (labels) => `json_extract(choices, ?) IN (${labels.map(() => '?').join(',')})`;
const pathOf = (field) => `$."${field}"`;

/**
 * SQL `WHERE` fragment (with its binds) that is true only if registering `people` people with the
 * `chosen` options still fits. Evaluated inside the INSERT/UPDATE itself, so two people racing for
 * the last place cannot both get it. `prev` ({ people, chosen }) is the registration being
 * edited: its own seats are excluded, and a limit is only checked when the edit takes more
 * (more people, or a move into a limited group), so lowering a limit never blocks an unrelated edit.
 * -> { where: '' | '(...) AND (...)', binds: [] }
 */
export function capacityWhere({ site, eventKey, selfId = '', people, rules, chosen = {}, prev = null }) {
  const parts = [];
  const binds = [];
  const add = (cond, condBinds, limit) => {
    parts.push(`${sumSql(cond)} + ? <= ?`);
    binds.push(site, eventKey, selfId, ...condBinds, people, limit);
  };
  const grew = !prev || people > prev.people;
  if (rules?.max != null && grew) add('', [], rules.max);
  for (const g of rules?.groups ?? []) {
    const label = chosen[g.field];
    if (!label || !g.labels.includes(label)) continue;
    const was = prev?.chosen?.[g.field];
    const wasIn = !!was && g.labels.includes(was);
    if (wasIn && !grew) continue;
    add(inGroup(g.labels), [pathOf(g.field), ...g.labels], g.limit);
  }
  return { where: parts.join(' AND '), binds };
}

export { sumSql, inGroup, pathOf };
