/**
 * Publishes the events flagged `eventbrite` to Eventbrite after each config.json save.
 * One organization ("Parroquia App"), one organizer profile per site.
 *
 * It does not look at the patch ops: it builds what each listing should be from the stored
 * config (event-type defaults and places resolved) and compares a hash of it with the one
 * last sent. So PUT, PATCH, rollback and edits to a type or a place all behave the same.
 *
 * Version 1: one listing per date and time, free ticket. Skipped: repeating events (rrule),
 * sign-up forms with a maximum of people, events without a future date, time or location.
 */
import { findEvent } from './registration-limits.js';

const API = 'https://www.eventbriteapi.com/v3';
const TIMEZONE = 'Europe/Madrid';
const DURATION_MS = 60 * 60 * 1000; // events only have a start time
const TICKET = { name: 'Entrada gratuita', free: true, quantity_total: 100 };
const LOCK_MS = 60 * 1000;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS eventbrite_sites (site TEXT PRIMARY KEY, organizer_id TEXT, locked_until INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS eventbrite_events (eb_id TEXT PRIMARY KEY, site TEXT NOT NULL, event_id TEXT NOT NULL, start_utc TEXT NOT NULL, hash TEXT NOT NULL, ticket_id TEXT, published INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS eventbrite_images (site TEXT NOT NULL, url TEXT NOT NULL, logo_id TEXT NOT NULL, PRIMARY KEY (site, url))',
  'CREATE TABLE IF NOT EXISTS eventbrite_content (eb_id TEXT PRIMARY KEY, hash TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS eventbrite_venues (site TEXT NOT NULL, place TEXT NOT NULL, venue_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (site, place))',
  'CREATE TABLE IF NOT EXISTS eventbrite_organizers (site TEXT PRIMARY KEY, hash TEXT NOT NULL)',
];

export const eventbriteEnabled = (env) => !!(env.EVENTBRITE_TOKEN && env.EVENTBRITE_ORG_ID && env.REGDB);

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((x) => x !== '' && x != null);
const text = (v) => String(list(v)[0] ?? '').trim();
// A config image: a string, or a list / { src | url } object of them.
const pickImage = (v) => {
  const p = list(v)[0];
  return String((p && typeof p === 'object' ? p.src || p.url : p) || '').trim();
};
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Eventbrite wants UTC without milliseconds.
const utc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Wall-clock time in Spain -> epoch ms (summer time included).
export function madridToUtc(date, hour, minute) {
  const guess = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`);
  const offset = (t) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: TIMEZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(new Date(t)).map((x) => [x.type, x.value]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  return guess - offset(guess - offset(guess));
}

function isoDate(v) {
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

// Eventbrite requires a town. Read it from "Street 1, 31500 Tudela, Navarra, España" and split the
// address in street / postcode / town, so the street line does not repeat the town.
export function townOf(address) {
  const parts = String(address ?? '').split(',').map((p) => p.trim()).filter((p) => p && !/^(españa|spain|francia|france)$/i.test(p));
  for (const [i, part] of parts.entries()) {
    const m = part.match(/^(.*?)\s*\b(\d{5})\b\s*(.*)$/); // "31500 Tudela", "Tudela 31500" or just "31500"
    if (!m) continue;
    const [, pre, code, post] = m;
    const city = post || pre || parts[i + 1];
    if (city) return { city, postal_code: code, street: [...parts.slice(0, i), post ? pre : ''].filter(Boolean).join(', ') };
  }
  // No postcode: "Street, Town[, Province]" -> the first part after the street that is not a number.
  const i = parts.findIndex((p, n) => n > 0 && !/\d/.test(p));
  return i === -1 ? null : { city: parts[i], street: parts.slice(0, i).join(', ') };
}

// Location value (place id, place name or free text) -> the venue to create.
function venueFor(cfg, value) {
  const norm = (s) => String(s ?? '').trim().toLowerCase();
  const places = cfg?.info?.places ?? [];
  const place = places.find((p) => p && norm(p.id) === norm(value)) || places.find((p) => p && norm(p.name) === norm(value));
  const name = String(place?.name || value).trim();
  const parsed = townOf(place?.address);
  const { street, ...own } = parsed ?? {};
  // A place without a usable address borrows the town of another place of the site.
  const town = parsed ? own : places.map((p) => townOf(p?.address)?.city).filter(Boolean).map((city) => ({ city }))[0];
  const [lat, lng] = String(place?.geo ?? '').split(',').map((n) => parseFloat(n));
  return {
    key: String(place?.id || name),
    venue: {
      name,
      address: {
        address_1: parsed ? street || name : String(place?.address || name).trim(),
        ...town,
        country: /(francia|france)\s*$/i.test(String(place?.address ?? '').trim()) ? 'FR' : 'ES',
        ...(Number.isFinite(lat) && Number.isFinite(lng) ? { latitude: String(lat), longitude: String(lng) } : {}),
      },
    },
  };
}

// The listings the config asks for: one per flagged event, future date and time.
export function desiredListings(cfg, now = Date.now()) {
  const out = [];
  const seen = new Set(); // the same date or time written twice is one listing
  for (const raw of cfg?.calendar?.events?.list ?? []) {
    if (!raw?.id) continue;
    // A null switch means "unset": it inherits the type's default, like a missing key.
    const own = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
    const e = findEvent({ ...cfg, calendar: { events: { list: [own] } } }, own.id);
    if (!e || e.eventbrite !== true) continue;
    if (list(e.rrule).some((r) => r !== 'never')) continue;
    if (e.registration === true && String(e.registrationMax ?? '') !== '') continue;
    const location = text(e.location);
    const type = (cfg?.['event-types']?.list ?? []).find((t) => String(t?.id || '').toLowerCase() === String(e.type || '').toLowerCase());
    const title = String(e.title || e.summary || type?.label || '').trim();
    if (!location || !title) continue;
    const description = text(e.description || e.notes);
    const summary = description.slice(0, 140);
    // The event's own images, or the group's (defaults first, then the group's own picture).
    const picture = list(e.images)[0] ?? list(type?.images)[0] ?? list(type?.image)[0];
    const image = pickImage(picture);
    for (const date of list(e.date).map(isoDate).filter(Boolean)) {
      for (const time of list(e.times)) {
        const m = String(time).match(/^\s*([01]?\d|2[0-3])[:.]([0-5]\d)/);
        if (!m) continue;
        const start = madridToUtc(date, Number(m[1]), Number(m[2]));
        if (!(start > now) || seen.has(`${e.id}|${start}`)) continue;
        seen.add(`${e.id}|${start}`);
        out.push({
          eventId: String(e.id),
          start: utc(start),
          ...venueFor(cfg, location),
          description,
          image,
          event: {
            name: { html: escapeHtml(title) },
            summary,
            start: { timezone: TIMEZONE, utc: utc(start) },
            end: { timezone: TIMEZONE, utc: utc(start + DURATION_MS) },
            currency: 'EUR',
          },
        });
      }
    }
  }
  return out;
}

// Which stored listing is which wanted one: same event and start first; then, for the same
// event, leftovers are paired in date order, so moving a date updates the listing.
export function matchListings(wanted, rows) {
  const free = [...rows].sort((a, b) => a.start_utc.localeCompare(b.start_utc));
  const take = (test) => {
    const i = free.findIndex(test);
    return i === -1 ? null : free.splice(i, 1)[0];
  };
  const sorted = [...wanted].sort((a, b) => a.start.localeCompare(b.start));
  const exact = sorted.map((w) => take((r) => r.event_id === w.eventId && r.start_utc === w.start));
  const pairs = sorted.map((w, i) => [w, exact[i] || take((r) => r.event_id === w.eventId)]);
  return { pairs, leftover: free };
}

async function call(env, path, body, method = 'POST') {
  const res = await fetch(`${API}${path}`, {
    method,
    // With a JSON content type Eventbrite looks for the arguments in the (empty) body and ignores the
    // query string ("type - This field is required"), so a GET carries no content type.
    headers: { Authorization: `Bearer ${env.EVENTBRITE_TOKEN}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Eventbrite ${path} -> ${res.status} ${data.error || ''} ${data.error_description || ''}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function hashOf(value) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const q = (env, sql, ...args) => env.REGDB.prepare(sql).bind(...args);

// The organizer profile wears the site's own name (info.title) and icon; the slug is only the key.
async function organizerId(env, slug, cfg) {
  const row = await q(env, 'SELECT organizer_id FROM eventbrite_sites WHERE site = ?', slug).first();
  const name = String(cfg?.info?.title || cfg?.title || slug).trim();
  const icon = pickImage(cfg?.theme?.icon) || pickImage(cfg?.icon);
  const url = icon && mediaUrl(cfg, slug, icon);
  const hash = await hashOf({ name, logo: url || '' });
  const saved = await q(env, 'SELECT hash FROM eventbrite_organizers WHERE site = ?', slug).first();
  if (row?.organizer_id && saved?.hash === hash) return row.organizer_id;
  const logo = url && (await optional(slug, () => logoId(env, slug, url, 'image-organizer-logo')));
  const organizer = { name, ...(logo ? { logo_id: logo } : {}) };
  let id = row?.organizer_id;
  if (id) {
    // Renaming or a new logo must not keep the events from being listed.
    if (!(await optional(slug, () => call(env, `/organizers/${id}/`, { organizer })))) return id;
  } else {
    const created = await call(env, `/organizations/${env.EVENTBRITE_ORG_ID}/organizers/`, {
      organizer: { ...organizer, website: `https://${slug.toLowerCase()}.parroquia.app` },
    });
    id = String(created.id);
    await q(env, 'UPDATE eventbrite_sites SET organizer_id = ? WHERE site = ?', id, slug).run();
  }
  // A logo that failed to upload is tried again on the next save.
  if (!url || logo) await q(env, 'INSERT OR REPLACE INTO eventbrite_organizers (site, hash) VALUES (?, ?)', slug, hash).run();
  return id;
}

async function venueId(env, slug, { key, venue }) {
  const hash = await hashOf(venue);
  const row = await q(env, 'SELECT venue_id, hash FROM eventbrite_venues WHERE site = ? AND place = ?', slug, key).first();
  if (row?.hash === hash) return row.venue_id;
  if (!venue.address.city) throw new Error(`place "${venue.name}" needs an address with its town`);
  const path = row ? `/venues/${row.venue_id}/` : `/organizations/${env.EVENTBRITE_ORG_ID}/venues/`;
  const saved = await call(env, path, { venue });
  const id = String(row?.venue_id || saved.id);
  await q(env, 'INSERT OR REPLACE INTO eventbrite_venues (site, place, venue_id, hash) VALUES (?, ?, ?, ?)', slug, key, id, hash).run();
  return id;
}

// Where a config image value lives, resolved like the website does (/media/a/b -> <base>/a-b).
export function mediaUrl(cfg, slug, value) {
  if (/^https?:\/\//.test(value)) return value;
  if (!value.startsWith('/media/')) return null;
  const base = cfg?._media?.base || `https://data.parroquia.app/${slug}`;
  return `${base}/${value.slice('/media/'.length).replace(/\//g, '-')}`;
}

// Image bytes, from R2 when it is our own file.
async function readImage(env, url) {
  const own = 'https://data.parroquia.app/';
  if (url.startsWith(own)) {
    const obj = await env.CONTENT.get(decodeURIComponent(url.slice(own.length)));
    if (obj) return obj.arrayBuffer();
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`image ${url} -> ${res.status}`);
  return res.arrayBuffer();
}

// Eventbrite takes JPEG and PNG only; the editor stores WebP.
async function toUploadable(env, bytes) {
  const [a, b] = new Uint8Array(bytes);
  if (a === 0xff && b === 0xd8) return { bytes, type: 'image/jpeg', name: 'event.jpg' };
  if (a === 0x89 && b === 0x50) return { bytes, type: 'image/png', name: 'event.png' };
  if (!env.IMAGES) throw new Error('the IMAGES binding is needed to convert this image');
  const out = await env.IMAGES.input(new Response(bytes).body)
    .transform({ width: 2160, fit: 'scale-down' })
    .output({ format: 'image/jpeg' });
  return { bytes: await out.response().arrayBuffer(), type: 'image/jpeg', name: 'event.jpg' };
}

// Upload once per site, URL and kind of image; returns Eventbrite's image id.
async function logoId(env, slug, url, type = 'image-event-logo') {
  const key = type === 'image-event-logo' ? url : `${type}|${url}`; // event keys stay as they were
  const row = await q(env, 'SELECT logo_id FROM eventbrite_images WHERE site = ? AND url = ?', slug, key).first();
  if (row) return row.logo_id;
  const file = await toUploadable(env, await readImage(env, url));
  const ins = await call(env, `/media/upload/?type=${type}`, null, 'GET');
  const form = new FormData();
  for (const [k, v] of Object.entries(ins.upload_data)) form.append(k, v);
  form.append(ins.file_parameter_name, new Blob([file.bytes], { type: file.type }), file.name); // must be last
  const res = await fetch(ins.upload_url, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`image upload -> ${res.status}`);
  const id = String((await call(env, '/media/upload/', { upload_token: ins.upload_token })).id);
  await q(env, 'INSERT OR REPLACE INTO eventbrite_images (site, url, logo_id) VALUES (?, ?, ?)', slug, key, id).run();
  return id;
}

// The long "About this event" text is separate from the event, and versioned.
async function setDescription(env, id, description) {
  const hash = await hashOf(description);
  const row = await q(env, 'SELECT hash FROM eventbrite_content WHERE eb_id = ?', id).first();
  if (row?.hash === hash || (!row && !description)) return;
  const current = await call(env, `/events/${id}/structured_content/?purpose=listing`, null, 'GET');
  const version = Number(current.page_version_number || 0) + 1;
  const html = description.split(/\n+/).map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  await call(env, `/events/${id}/structured_content/${version}/`, {
    modules: [{ type: 'text', data: { body: { type: 'text', text: html, alignment: 'left' } } }],
    publish: true,
    purpose: 'listing',
  });
  await q(env, 'INSERT OR REPLACE INTO eventbrite_content (eb_id, hash) VALUES (?, ?)', id, hash).run();
}

// A missing picture or text must not keep the event from being listed.
async function optional(slug, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`eventbrite: ${slug}:`, err.message);
    return null;
  }
}

// Create or update one listing. The row is stored as soon as the event exists, so a failure
// in a later step is resumed by the next save instead of creating a second event.
async function upsert(env, slug, cfg, want, row) {
  const event = {
    ...want.event,
    organizer_id: await organizerId(env, slug, cfg),
    venue_id: await venueId(env, slug, want),
  };
  const url = want.image && mediaUrl(cfg, slug, want.image);
  const logo = url && (await optional(slug, () => logoId(env, slug, url)));
  if (logo) event.logo_id = logo;
  const hash = await hashOf(event);
  let { eb_id: id, ticket_id: ticket, published } = row || {};
  if (!id) {
    id = String((await call(env, `/organizations/${env.EVENTBRITE_ORG_ID}/events/`, { event })).id);
    await q(env, 'INSERT INTO eventbrite_events (eb_id, site, event_id, start_utc, hash) VALUES (?, ?, ?, ?, ?)', id, slug, want.eventId, want.start, hash).run();
  } else if (row.hash !== hash) {
    await call(env, `/events/${id}/`, { event });
    await q(env, 'UPDATE eventbrite_events SET start_utc = ?, hash = ? WHERE eb_id = ?', want.start, hash, id).run();
  }
  if (!ticket) {
    ticket = String((await call(env, `/events/${id}/ticket_classes/`, { ticket_class: TICKET })).id);
    await q(env, 'UPDATE eventbrite_events SET ticket_id = ? WHERE eb_id = ?', ticket, id).run();
  }
  await optional(slug, () => setDescription(env, id, want.description));
  if (!published) {
    await call(env, `/events/${id}/publish/`);
    await q(env, 'UPDATE eventbrite_events SET published = 1 WHERE eb_id = ?', id).run();
  }
}

// One pass over a site. A failing listing is logged and does not stop the others.
async function reconcile(env, slug) {
  const obj = await env.CONTENT.get(`${slug}/config.json`);
  const cfg = obj ? JSON.parse(await obj.text()) : {}; // deleted site: nothing is wanted
  const now = Date.now();
  const { results } = await q(env, 'SELECT * FROM eventbrite_events WHERE site = ?', slug).all();
  // Listings that already started are history: never touched again.
  const { pairs, leftover } = matchListings(desiredListings(cfg, now), results.filter((r) => Date.parse(r.start_utc) > now));
  const attempt = async (row, fn) => {
    await q(env, 'UPDATE eventbrite_sites SET locked_until = ? WHERE site = ?', Date.now() + LOCK_MS, slug).run();
    try {
      await fn();
    } catch (err) {
      console.error(`eventbrite: ${slug}:`, err.message);
      // Deleted by hand on Eventbrite: forget it, so a later save creates it again.
      if (err.status === 404 && row) await q(env, 'DELETE FROM eventbrite_events WHERE eb_id = ?', row.eb_id).run();
    }
  };
  // Unflagged or removed. Eventbrite refuses this once there are orders: cancel those by hand.
  for (const row of leftover.filter((r) => r.published)) {
    await attempt(row, async () => {
      await call(env, `/events/${row.eb_id}/unpublish/`);
      await q(env, 'UPDATE eventbrite_events SET published = 0 WHERE eb_id = ?', row.eb_id).run();
    });
  }
  for (const [want, row] of pairs) await attempt(row, () => upsert(env, slug, cfg, want, row));
}

// Entry point, run in waitUntil after a save. Never throws. One run per site at a time:
// a save that arrives meanwhile marks the site dirty and the running one goes round again.
export async function syncEventbrite(env, slug) {
  if (!eventbriteEnabled(env)) return;
  try {
    for (const sql of SCHEMA) await env.REGDB.prepare(sql).run();
    await q(env, 'INSERT OR IGNORE INTO eventbrite_sites (site) VALUES (?)', slug).run();
    await q(env, 'UPDATE eventbrite_sites SET dirty = 1 WHERE site = ?', slug).run();
    for (;;) {
      const lock = await q(env, 'UPDATE eventbrite_sites SET locked_until = ?, dirty = 0 WHERE site = ? AND locked_until < ? AND dirty = 1', Date.now() + LOCK_MS, slug, Date.now()).run();
      if (!lock.meta.changes) return;
      try {
        await reconcile(env, slug);
      } finally {
        await q(env, 'UPDATE eventbrite_sites SET locked_until = 0 WHERE site = ?', slug).run();
      }
    }
  } catch (err) {
    console.error(`eventbrite: sync failed for ${slug}:`, err);
  }
}
