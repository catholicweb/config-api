/**
 * Read-only pass-through to misas.org for the editor, which cannot call it directly (no CORS
 * headers there). Only the two calls the editor needs, with validated parameters.
 * CORS for api.parroquia.app is added by the zone rule, as for the other GET routes.
 *
 *   GET /misas/search?lat=&lon=[&offset=]  churches around a point, nearest first, 20 a page
 *   GET /misas/parish?uri=                 one church: timetable and contact details
 */
const API = 'https://misas.org/api';
const RADIUS_M = 25000;
const SEARCH_FIELDS = ['id', 'name', 'uri', 'addr', 'loc', 'prov', 'zip', 'lat', 'long', 'pic'];
// `feasts.masses` (times on Holy Week and other feasts) is passed on but not used yet. Future
// job: compare it with the site's events on those days.
const PARISH_FIELDS = ['uri', 'name', 'address', 'telephone', 'email', 'web', 'facebook', 'youtube', 'instagram', 'twitter', 'periods', 'adorations', 'adorations_comment', 'feasts'];

const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj?.[k] ?? null]));
const fail = (error, status) => Response.json({ error }, { status });

/** The misas.org URL for a request, or null if its parameters are not valid. */
export function upstreamUrl(url) {
  if (url.pathname === '/misas/search') {
    const lat = Number(url.searchParams.get('lat') || NaN);
    const lon = Number(url.searchParams.get('lon') || NaN);
    const offset = Number(url.searchParams.get('offset') || 0);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && Number.isInteger(offset) && offset >= 0 && offset <= 1000)) return null;
    const pos = `[${lon},${lat},${RADIUS_M}]`;
    return `${API}/parishsearch?sortbypos=${pos}&country=es&offset=${offset}&pos=${pos}`;
  }
  const uri = url.searchParams.get('uri') || '';
  return url.pathname === '/misas/parish' && /^[a-z0-9-]{1,200}$/.test(uri) ? `${API}/parishbyuri/${uri}` : null;
}

export async function handleMisas(url) {
  const target = upstreamUrl(url);
  if (!target) return fail('bad request', 400);
  try {
    const res = await fetch(target, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return fail('misas.org error', res.status === 404 ? 404 : 502);
    const data = await res.json();
    const body = url.pathname === '/misas/search'
      ? { count: data.count || 0, offset: data.offset || 0, parishes: (data.pars || []).map((p) => pick(p, SEARCH_FIELDS)) }
      : pick(data, PARISH_FIELDS);
    return Response.json(body, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  } catch {
    return fail('misas.org unreachable', 502);
  }
}
