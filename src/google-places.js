/**
 * Google Places (New) for the editor. Editor-gated in worker.js: the key costs money.
 * Nothing is cached or stored here (Google's terms allow keeping only the place id).
 * Needs the secret GOOGLE_MAPS_API_KEY.
 *
 *   GET /sites/:slug/google/find?name=&lat=&lon=            ids of the parishes within ~300 m
 *   GET /sites/:slug/google/find?...&names=1                places to pick from by hand
 *   GET /sites/:slug/google/place?id=                       contact details of one place
 *   GET /sites/:slug/google/resolve?url=                    full URL behind a Maps share link
 */
const API = 'https://places.googleapis.com/v1';
const DETAILS = 'id,displayName,formattedAddress,location,nationalPhoneNumber,websiteUri,googleMapsUri';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function google(env, path, mask, body) {
  const res = await fetch(`${API}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Goog-Api-Key': env.GOOGLE_MAPS_API_KEY, 'X-Goog-FieldMask': mask, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`google ${res.status}`);
  return res.json();
}

const SHORT = new Set(['maps.app.goo.gl', 'goo.gl']);
const MAPS = /^(www\.|maps\.)?google\.(com?\.)?[a-z]{2,3}$/;

/** Follows a share link to its Google Maps URL, or null. Only the short hosts are ever requested. */
export async function resolveMapsLink(link, fetcher = fetch) {
  let url;
  try { url = new URL(link); } catch { return null; }
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== 'https:' || !SHORT.has(url.hostname)) return null;
    const res = await fetcher(url.href, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const location = res.headers.get('location');
    if (!location) return null;
    let next = new URL(location, url);
    // From Europe Google may put its cookie page in between.
    if (next.hostname.startsWith('consent.google.')) next = new URL(next.searchParams.get('continue') || next.href);
    if (MAPS.test(next.hostname)) return next.href;
    url = next;
  }
  return null;
}

export async function handleGoogle(env, url) {
  if (url.pathname.replace(/\/$/, '').endsWith('/resolve')) {
    const full = await resolveMapsLink(url.searchParams.get('url') || '').catch(() => null);
    return full ? json({ url: full }) : json({ error: 'not a maps link' }, 400);
  }
  if (!env.GOOGLE_MAPS_API_KEY) return json({ error: 'google not configured' }, 503);
  const q = url.searchParams;
  try {
    if (url.pathname.replace(/\/$/, '').endsWith('/place')) {
      const id = q.get('id') || '';
      if (!/^[\w-]{10,300}$/.test(id)) return json({ error: 'bad request' }, 400);
      return json(await google(env, `/places/${id}?languageCode=es`, DETAILS));
    }
    const name = (q.get('name') || '').trim().slice(0, 200);
    const lat = Number(q.get('lat') || NaN);
    const lon = Number(q.get('lon') || NaN);
    if (!name || !(Math.abs(lat) < 89 && Math.abs(lon) <= 180)) return json({ error: 'bad request' }, 400);
    // Picking by hand looks further (~2 km) than automatic matching (~300 m).
    const byHand = q.get('names');
    const dLat = byHand ? 0.018 : 0.0027; // ~2 km or ~300 m
    const dLon = dLat / Math.cos((lat * Math.PI) / 180);
    // Ids alone are free; names (for picking by hand) are a paid call.
    const area = { languageCode: 'es', locationRestriction: { rectangle: { low: { latitude: lat - dLat, longitude: lon - dLon }, high: { latitude: lat + dLat, longitude: lon + dLon } } } };
    if (byHand) {
      // Anything with that name, any church around whatever it is called, and whatever stands
      // within 50 m. Churches first.
      const mask = 'places.id,places.displayName,places.formattedAddress,places.types,places.location';
      const found = await Promise.all([
        google(env, '/places:searchText', mask, { ...area, textQuery: name }),
        google(env, '/places:searchText', mask, { ...area, textQuery: 'iglesia', includedType: 'church' }),
        google(env, '/places:searchNearby', mask, { languageCode: 'es', locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: 50 } } }),
      ]);
      const all = [...new Map(found.flatMap((r) => r.places || []).map((p) => [p.id, p])).values()];
      const rank = (p) => (p.types?.includes('church') ? 0 : p.types?.includes('place_of_worship') ? 1 : 2);
      return json({ places: all.sort((a, b) => rank(a) - rank(b)) });
    }
    // Only ids are asked for, which is free.
    const data = await google(env, '/places:searchText', 'places.id', { ...area, textQuery: 'parroquia' });
    return json({ places: data.places || [] });
  } catch (e) {
    console.error('[google]', e.message);
    return json({ error: 'google unreachable' }, 502);
  }
}
