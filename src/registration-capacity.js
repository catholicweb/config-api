/**
 * Capacity of an event's registrations (DB side of registration-limits.js).
 *
 *   GET /api/register/availability?site=&event=   what is left (public, counts only)
 *
 * People on the waiting list (`registrations.waitlist = 1`, a normal registration with a flag) never
 * count. The chosen option of every limited "choice" question is kept in the plaintext column
 * `registrations.choices` ({ [questionId]: option label }), next to `people`: that is what lets a
 * single INSERT/UPDATE check a limit atomically and the public availability endpoint count
 * without decrypting anything. Option labels are not personal data (the personal blob stays
 * encrypted). Both columns are added on first use (also in migrations/0003_registration_limits.sql),
 * and rows created before `choices` existed are filled in lazily (backfillChoices).
 */
import { validateSlug } from './index.js';
import { db, open, siteKeys, loadSiteConfig, validEventKey } from './registration.js';
import { registrationRules, chosenOptions, closedReason, inGroup, pathOf, sumSql } from './registration-limits.js';

const ready = new WeakMap();
// Adds `choices` and `waitlist` to `registrations` once per database binding (and only if missing).
export function ensureSchema(env) {
  const d = db(env);
  if (!ready.has(d)) {
    ready.set(
      d,
      (async () => {
        const cols = await d.prepare("SELECT name FROM pragma_table_info('registrations')").all();
        const have = new Set((cols.results || []).map((c) => c.name));
        if (!have.has('choices')) await d.prepare('ALTER TABLE registrations ADD COLUMN choices TEXT').run();
        if (!have.has('waitlist')) await d.prepare('ALTER TABLE registrations ADD COLUMN waitlist INTEGER NOT NULL DEFAULT 0').run();
      })().catch((e) => {
        ready.delete(d);
        throw e;
      }),
    );
  }
  return ready.get(d);
}

// Rows without `choices` (made before the column existed, or while the event had no limits):
// decrypt once and store their options.
export async function backfillChoices(env, keys, slug, eventKey, rules) {
  if (!rules?.groups.length) return;
  const { results } = await db(env)
    .prepare('SELECT id, iv, data FROM registrations WHERE site = ? AND event_key = ? AND choices IS NULL')
    .bind(slug, eventKey)
    .all();
  for (const row of results || []) {
    const data = await open(keys, slug, row.id, row);
    await db(env)
      .prepare('UPDATE registrations SET choices = ? WHERE id = ? AND choices IS NULL')
      .bind(JSON.stringify(chosenOptions(data?.extra, rules)), row.id)
      .run();
  }
}

const sum = async (env, slug, eventKey, cond, binds) =>
  Number((await db(env).prepare(`SELECT ${sumSql(cond)} AS n`).bind(slug, eventKey, '', ...binds).first())?.n) || 0;

/**
 * What is left for an event (counts only, no personal data; the endpoint is public).
 * -> { closed: 'ended'|'closed'|null, max, taken, left, options: { [questionId]: { [label]: { left, full } } } }
 *    max/left are null when there is no overall limit; an option's `left` is the tighter of its
 *    group's and the overall one. Without rules (unknown event) everything is open and unlimited.
 */
export async function availability(env, keys, slug, eventKey, rules, now = Date.now()) {
  if (!rules) return { closed: null, max: null, taken: 0, left: null, options: {} };
  await ensureSchema(env);
  if (rules.groups.length) await backfillChoices(env, keys, slug, eventKey, rules);
  const taken = await sum(env, slug, eventKey, '', []);
  const left = rules.max == null ? null : Math.max(0, rules.max - taken);
  const options = {};
  for (const g of rules.groups) {
    const used = await sum(env, slug, eventKey, inGroup(g.labels), [pathOf(g.field), ...g.labels]);
    const groupLeft = Math.max(0, g.limit - used);
    const l = left == null ? groupLeft : Math.min(groupLeft, left);
    options[g.field] ??= {};
    for (const label of g.labels) options[g.field][label] = { left: l, full: l <= 0 };
  }
  return { closed: closedReason(rules, now), max: rules.max, taken, left, options };
}

const json = (obj, status = 200) => Response.json(obj, { status, headers: { 'Cache-Control': 'no-store' } });

// GET /api/register/availability?site=<slug>&event=<key>  (public: counts only, no personal data)
export async function getAvailability(env, url) {
  const slug = url.searchParams.get('site');
  const event = url.searchParams.get('event');
  if (!validateSlug(slug)) return json({ error: 'invalid site' }, 400);
  if (!validEventKey(event)) return json({ error: 'invalid event' }, 400);
  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  const rules = registrationRules(await loadSiteConfig(env, slug), event);
  return json({ ok: true, ...(await availability(env, keys, slug, event, rules)) });
}
