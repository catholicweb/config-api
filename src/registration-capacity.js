/**
 * Capacity of an event's registrations (DB side of registration-limits.js).
 *
 * The chosen option of every limited "choice" question is kept in the plaintext column
 * `registrations.choices` ({ [questionId]: option label }), next to `people`: that is what lets a
 * single INSERT/UPDATE check a limit atomically and the public availability endpoint count
 * without decrypting anything. Option labels are not personal data (the personal blob stays
 * encrypted). The column is added on first use (also in migrations/0003_registration_limits.sql),
 * and rows created before it existed are filled in lazily (backfillChoices).
 */
import { db, open } from './registration.js';
import { chosenOptions, closedReason, inGroup, pathOf, sumSql } from './registration-limits.js';

let columnReady = null;
// `ALTER TABLE ... ADD COLUMN choices`, once per isolate and only if it is missing.
export function ensureChoicesColumn(env) {
  if (!columnReady) {
    columnReady = (async () => {
      const has = await db(env).prepare("SELECT COUNT(*) AS n FROM pragma_table_info('registrations') WHERE name = 'choices'").first();
      if (!has?.n) await db(env).prepare('ALTER TABLE registrations ADD COLUMN choices TEXT').run();
    })().catch((e) => {
      columnReady = null;
      throw e;
    });
  }
  return columnReady;
}
// Tests build a fresh database per test.
export function resetCapacityCache() {
  columnReady = null;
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
  if (rules.groups.length) {
    await ensureChoicesColumn(env);
    await backfillChoices(env, keys, slug, eventKey, rules);
  }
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
