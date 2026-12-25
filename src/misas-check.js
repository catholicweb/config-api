/**
 * Compares each site's `mass` events with misas.org, for one ordinary week.
 *
 * misas.org is read through the same quick-find proxy the editor uses. For a given date it
 * returns the parishes around a point with the Masses held THAT day, so the comparison is
 * simply date by date. Places are matched by `misasId` when the editor saved one, else by
 * position and name. Results are kept in D1 (one row per site) for the monthly email.
 */
import { getMeta, setMeta } from './stats-archive.js';

const API = 'https://5ejmibz3st5c2bwdloszdeck3u0qauwt.lambda-url.eu-west-1.on.aws/quick-find';
const DAY = 86400000;
const RADIUS_M = 15000;
const CLUSTER_M = 10000;
const MAX_AGE_DAYS = 45;
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
// Fixed holidays (MM-DD) whose timetables differ from an ordinary week.
const HOLIDAYS = ['03-19', '07-25', '08-15', '10-12', '11-01', '12-03', '12-06', '12-08'];

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const toISO = (s) => (String(s).includes('/') ? String(s).split('/').reverse().map((p) => p.padStart(2, '0')).join('-') : String(s).slice(0, 10));

export function normTime(value) {
  const m = /^\s*(\d{1,2})[:.](\d{2})/.exec(String(value ?? ''));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}

/** Easter Sunday of a year, as ms UTC. */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(y, Math.floor(n / 31) - 1, (n % 31) + 1);
}

function isSpecial(ms) {
  const md = iso(ms).slice(5);
  const e = easter(new Date(ms).getUTCFullYear());
  return HOLIDAYS.includes(md) || md >= '12-22' || md <= '01-07' || (ms >= e - 7 * DAY && ms <= e + DAY);
}

/** The first Monday-to-Sunday week after `now` without holidays, as 7 ISO dates. */
export function ordinaryWeek(now = new Date()) {
  let start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAY;
  while (new Date(start).getUTCDay() !== 1) start += DAY;
  for (;;) {
    const week = Array.from({ length: 7 }, (_, i) => start + i * DAY);
    if (!week.some(isSpecial)) return week.map(iso);
    start += 7 * DAY;
  }
}

const isEmpty = (v) => v === '' || (Array.isArray(v) && v.every((x) => x === ''));

/** The site's mass events, with their type's defaults applied (as web-template's buildEvents does). */
export function massEvents(config, now = new Date()) {
  const type = list(config?.['event-types']?.list).find((t) => fold(t?.id) === 'mass');
  const today = iso(now.getTime());
  return list(config?.calendar?.events?.list)
    .filter((ev) => fold(ev?.type) === 'mass')
    .map((ev) => {
      const e = { ...(type?.defaults || {}), ...Object.fromEntries(Object.entries(ev).filter(([, v]) => !isEmpty(v))) };
      const rules = list(e.rrule).map((r) => String(r).toUpperCase());
      return {
        times: list(e.times).join('||').split('||').map(normTime).filter(Boolean),
        dates: list(e.date).filter(Boolean).map(toISO).filter((d) => d >= today),
        byday: rules.filter((r) => DAYS.includes(r)),
        byweek: rules.filter((r) => /^WEEK[1-5]$/.test(r)),
        except: list(e.except).filter(Boolean).map(toISO),
        locations: list(e.location).filter(Boolean),
      };
    });
}

export function occursOn(ev, date) {
  if (ev.except.includes(date)) return false;
  if (ev.dates.includes(date)) return true;
  const d = new Date(date);
  if (!ev.byday.includes(DAYS[d.getUTCDay()])) return false;
  if (ev.byweek.length && !ev.byweek.includes(`WEEK${Math.ceil(d.getUTCDate() / 7)}`)) return false;
  // A recurring event with upcoming dates starts at the first one.
  return !ev.dates.length || date >= [...ev.dates].sort()[0];
}

function position(value) {
  const [lat, lon] = String(value ?? '').split(',').map((s) => parseFloat(s));
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

export function meters(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

const GENERIC = new Set(['iglesia', 'parroquia', 'eliza', 'parrokia', 'ermita', 'capilla', 'san', 'santa', 'santo', 'nuestra', 'senora', 'del', 'las', 'los']);
const words = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !GENERIC.has(w));

/** The misas.org parish of a place, or null when there is none or several could be it. */
export function matchParish(place, parishes) {
  if (place.misasId) return parishes.find((p) => String(p.id) === String(place.misasId)) || null;
  const near = parishes
    .map((p) => ({ p, d: meters(place.pos, { lat: Number(p.lat), lon: Number(p.long) }) }))
    .filter((x) => x.d <= 200);
  const close = near.filter((x) => x.d <= 50);
  if (close.length === 1) return close[0].p;
  const mine = words(place.name);
  const named = near.filter((x) => words(x.p.name).some((w) => mine.includes(w)));
  return named.length === 1 ? named[0].p : null;
}

async function fetchDay(env, pos, date) {
  const url = `${env.MISAS_API_URL || API}?lat=${pos.lat}&lon=${pos.lon}&radius=${RADIUS_M}&date=${date}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`misas.org ${res.status}`);
  const data = (await res.json())?.morg?.data;
  if (!Array.isArray(data)) throw new Error('misas.org: unexpected answer');
  return data;
}

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const unique = (times) => [...new Set(times)].sort();

/** Compare one site config. Throws if misas.org cannot be read, so a failure never looks like "no Masses". */
export async function compareSite(env, config, now = new Date()) {
  const massType = list(config?.['event-types']?.list).find((t) => fold(t?.id) === 'mass');
  // Masses imported from an external calendar are not in the config: comparing would only give false alarms.
  if (list(massType?.calendar).some(Boolean)) return { skipped: 'imported calendar' };

  const events = massEvents(config, now);
  const places = list(config?.info?.places)
    .map((p) => ({ ...p, pos: position(p?.geo) }))
    .filter((p) => p.pos);
  for (const p of places) p.events = events.filter((e) => e.locations.some((l) => l === p.id || fold(l) === fold(p.name)));
  const checked = places.filter((p) => p.events.length);
  if (!checked.length) return { skipped: 'no places with masses' };

  const week = ordinaryWeek(now);
  const clusters = [];
  for (const p of checked) {
    const c = clusters.find((x) => meters(x.pos, p.pos) <= CLUSTER_M);
    if (c) c.places.push(p);
    else clusters.push({ pos: p.pos, places: [p] });
  }

  const result = { checkedAt: iso(now.getTime()), from: week[0], to: week[6], places: [], unmatched: [] };
  for (const cluster of clusters) {
    const byDay = [];
    for (const date of week) byDay.push(await fetchDay(env, cluster.pos, date));
    const parishes = [...new Map(byDay.flat().map((p) => [String(p.id), p])).values()];
    for (const place of cluster.places) {
      const parish = matchParish(place, parishes);
      if (!parish) {
        result.unmatched.push(place.name);
        continue;
      }
      const diffs = [];
      week.forEach((date, i) => {
        const web = unique(place.events.filter((e) => occursOn(e, date)).flatMap((e) => e.times));
        const misas = unique(byDay[i].filter((p) => String(p.id) === String(parish.id)).flatMap((p) => list(p.mass)).map((m) => normTime(m.time)).filter(Boolean));
        if (!sameList(web, misas)) diffs.push({ date, web, misas });
      });
      result.places.push({ name: place.name, address: place.address || '', misasId: String(parish.id), diffs });
    }
  }
  return result;
}

async function readConfig(env, slug) {
  const obj = await env.CONTENT.get(`${slug}/config.json`);
  return obj ? JSON.parse(await obj.text()) : null;
}

/** Check one site now and keep the result. */
export async function checkSite(env, slug, now = new Date()) {
  const config = await readConfig(env, slug);
  if (!config) return { skipped: 'no config' };
  const siteUrl = config.dev?.siteurl ? `https://${String(config.dev.siteurl).replace(/^https?:\/\//i, '')}` : `https://${slug}.parroquia.app`;
  const result = { checkedAt: iso(now.getTime()), siteUrl, ...(await compareSite(env, config, now)) };
  await setMeta(env.REGDB, `misas:${slug}`, JSON.stringify(result));
  return result;
}

/** Stored result of a site, if recent enough. */
export async function loadCheck(env, slug, now = new Date()) {
  const raw = env.REGDB && (await getMeta(env.REGDB, `misas:${slug}`));
  if (!raw) return null;
  const r = JSON.parse(raw);
  return now.getTime() - Date.parse(r.checkedAt) <= MAX_AGE_DAYS * DAY ? r : null;
}

/** Daily cron: one site per run, in turn, to stay within the Worker's subrequest limit. */
export async function runMisasCheck(env, now = new Date()) {
  if (!env.REGDB) return { skipped: 'REGDB not bound' };
  const obj = await env.CONTENT.get('slugs.json');
  const slugs = obj ? (JSON.parse(await obj.text()).slugs || []).filter((s) => typeof s === 'string') : [];
  if (!slugs.length) return { skipped: 'no sites' };
  const slug = slugs[Math.floor(now.getTime() / DAY) % slugs.length];
  const r = await checkSite(env, slug, now);
  return { slug, skipped: r.skipped, differences: r.places?.reduce((n, p) => n + p.diffs.length, 0), unmatched: r.unmatched?.length };
}
