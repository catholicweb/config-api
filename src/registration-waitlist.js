/**
 * Waiting list of event registrations (companion of registration.js).
 *
 * When an option (or the whole event) is full, the web form offers "let me know if a space frees up".
 * That only stores the person here; NOTHING is emailed to them automatically (no cron, no trigger
 * when a registration is cancelled or reduced). The organizers see the list under the registrations
 * table of the editor and write to the people by hand.
 *
 *   POST   /api/register/waitlist                 join (Turnstile like a registration)
 *   GET    /api/register/availability?site=&event=  what is left (public, counts only)
 * Editor-gated (routed in worker.js):
 *   GET    /sites/:slug/registrations/waitlist[?event=<key>]
 *   DELETE /sites/:slug/registrations/waitlist/:id
 *
 * Same private D1 database as the registrations (table `registration_waitlist`, created on first
 * use, also in migrations/0003_registration_limits.sql). Name, phone, email and answers are one
 * AES-GCM blob per row, bound to the row (AAD `site|wl:id`); only an HMAC of the email is in the
 * clear (de-duplication and rate limiting). Deleted with the retention purge.
 */
import { validateSlug, validateEmail, normalizeEmail, readJsonBody, generateToken } from './index.js';
import {
  LIMITS, RATE_PER_EMAIL_HOUR, siteKeys, seal, open, emailDigest, db, loadSiteConfig, allowedHostnames,
  verifyTurnstile, cleanExtra, str, validEventKey, siteExists,
} from './registration.js';
import { notifySubscribers } from './registration-notify.js';
import { registrationRules } from './registration-limits.js';
import { availability } from './registration-capacity.js';

const json = (obj, status = 200) => Response.json(obj, { status, headers: { 'Cache-Control': 'no-store' } });
const wlId = (id) => `wl:${id}`;

let tableReady = null;
export function ensureWaitlistTable(env) {
  if (!tableReady) {
    tableReady = db(env)
      .prepare(
        'CREATE TABLE IF NOT EXISTS registration_waitlist (id TEXT PRIMARY KEY, site TEXT NOT NULL, event_key TEXT NOT NULL, event_label TEXT, people INTEGER NOT NULL, email_hmac TEXT NOT NULL, iv TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL)',
      )
      .run()
      .then(() => db(env).prepare('CREATE INDEX IF NOT EXISTS idx_wl_site_event ON registration_waitlist(site, event_key)').run())
      .catch((e) => {
        tableReady = null;
        throw e;
      });
  }
  return tableReady;
}
// Tests build a fresh database per test.
export function resetWaitlistTableCache() {
  tableReady = null;
}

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

// POST /api/register/waitlist
export async function joinWaitlist(env, request, ctx) {
  const body = await readJsonBody(request);
  if (!body.ok) return json({ error: body.error }, 400);
  const d = body.data && typeof body.data === 'object' ? body.data : {};
  const slug = d.site;
  if (!validateSlug(slug)) return json({ error: 'invalid site' }, 400);
  if (!validEventKey(d.event)) return json({ error: 'invalid event' }, 400);
  const name = str(d.name, LIMITS.name);
  const phone = str(d.phone, LIMITS.phone);
  const email = str(d.email, LIMITS.email);
  const people = Number(d.people);
  const extra = cleanExtra(d.extra);
  if (!name) return json({ error: 'name is required' }, 400);
  if (phone && !/^[+()\d\s.\-]{5,}$/.test(phone)) return json({ error: 'a valid phone is required' }, 400);
  if (!validateEmail(email)) return json({ error: 'a valid email is required' }, 400);
  if (!Number.isInteger(people) || people < 1 || people > LIMITS.people) {
    return json({ error: `people must be a whole number between 1 and ${LIMITS.people}` }, 400);
  }
  if (d.consent !== true) return json({ error: 'consent is required' }, 400);
  if (typeof d.website === 'string' && d.website) return json({ error: 'rejected' }, 400);

  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  if (!(await siteExists(env, slug))) return json({ error: 'unknown site' }, 404);

  const cfg = await loadSiteConfig(env, slug);
  const hostnames = await allowedHostnames(env, slug, cfg);
  const captcha = await verifyTurnstile(env, d.turnstile, request.headers.get('CF-Connecting-IP') || '', hostnames);
  if (!captcha.ok) return json({ error: captcha.error }, captcha.status);

  await ensureWaitlistTable(env);
  const now = Date.now();
  const mac = await emailDigest(keys, email);
  const recent = await db(env)
    .prepare('SELECT COUNT(*) AS n FROM registration_waitlist WHERE email_hmac = ? AND created_at > ?')
    .bind(mac, now - 3_600_000)
    .first();
  if ((recent?.n ?? 0) >= RATE_PER_EMAIL_HOUR) return json({ error: 'too many requests, try later' }, 429);

  const eventLabel = str(d.eventLabel, LIMITS.label) || d.event;
  const fields = { name, phone, email: normalizeEmail(email), people, ...(extra ? { extra } : {}), lang: str(d.lang, 12) };
  // The same person asking twice for the same event keeps one entry (and their place in the queue).
  const existing = await db(env)
    .prepare('SELECT id FROM registration_waitlist WHERE site = ? AND event_key = ? AND email_hmac = ?')
    .bind(slug, d.event, mac)
    .first();
  const id = existing?.id || generateToken().slice(0, 32);
  const sealed = await seal(keys, slug, wlId(id), fields);
  const check = await open(keys, slug, wlId(id), sealed).catch(() => null);
  if (!check || check.email !== fields.email) return json({ error: 'could not save request' }, 500);
  let saved = false;
  try {
    const r = existing
      ? await db(env)
          .prepare('UPDATE registration_waitlist SET people = ?, iv = ?, data = ?, event_label = ? WHERE id = ?')
          .bind(people, sealed.iv, sealed.data, eventLabel, id)
          .run()
      : await db(env)
          .prepare('INSERT INTO registration_waitlist (id, site, event_key, event_label, people, email_hmac, iv, data, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
          .bind(id, slug, d.event, eventLabel, people, mac, sealed.iv, sealed.data, now)
          .run();
    saved = r?.success !== false && Number(r?.meta?.changes) === 1;
  } catch (e) {
    console.error('waitlist: save failed:', e?.message);
  }
  if (!saved) return json({ error: 'could not save request' }, 500);
  if (!existing) {
    const note = notifySubscribers(env, slug, 'waitlist', { eventKey: d.event, eventLabel, fields }).catch((e) =>
      console.error('waitlist: notification failed:', e?.message),
    );
    if (ctx?.waitUntil) ctx.waitUntil(note);
  }
  return json({ ok: true }, 201);
}

// Someone who got a place no longer needs to wait: drop their entries for that event (best effort).
export async function removeWaitlistEntries(env, slug, eventKey, mac) {
  try {
    await ensureWaitlistTable(env);
    await db(env).prepare('DELETE FROM registration_waitlist WHERE site = ? AND event_key = ? AND email_hmac = ?').bind(slug, eventKey, mac).run();
  } catch (e) {
    console.error('waitlist: cleanup failed:', e?.message);
  }
}

// GET /sites/:slug/registrations/waitlist[?event=<key>] (caller already authorized for `slug`)
export async function listWaitlist(env, slug, url) {
  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  await ensureWaitlistTable(env);
  const event = url.searchParams.get('event');
  const stmt = event
    ? db(env).prepare('SELECT * FROM registration_waitlist WHERE site = ? AND event_key = ? ORDER BY created_at').bind(slug, event)
    : db(env).prepare('SELECT * FROM registration_waitlist WHERE site = ? ORDER BY created_at').bind(slug);
  const { results } = await stmt.all();
  const items = [];
  for (const row of results || []) {
    const data = (await open(keys, slug, wlId(row.id), row)) || {};
    items.push({
      id: row.id, event: row.event_key, eventLabel: row.event_label, createdAt: row.created_at,
      name: data.name, phone: data.phone, email: data.email, people: row.people, extra: data.extra || [],
    });
  }
  return json({ ok: true, slug, total: items.length, people: items.reduce((n, i) => n + i.people, 0), waitlist: items });
}

// DELETE /sites/:slug/registrations/waitlist/:id
export async function deleteWaitlistEntry(env, slug, id) {
  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  if (!/^[0-9a-f]{32}$/.test(id)) return json({ error: 'not found' }, 404);
  await ensureWaitlistTable(env);
  const r = await db(env).prepare('DELETE FROM registration_waitlist WHERE id = ? AND site = ?').bind(id, slug).run();
  if (r?.success === false || Number(r?.meta?.changes) !== 1) return json({ error: 'not found' }, 404);
  return json({ ok: true });
}

// Retention (daily cron): the waiting list is not kept forever either.
export async function purgeWaitlist(env, cutoff) {
  if (!db(env)) return 0;
  await ensureWaitlistTable(env);
  const r = await db(env).prepare('DELETE FROM registration_waitlist WHERE created_at < ?').bind(cutoff).run();
  return r?.meta?.changes ?? 0;
}
