/**
 * Google Places (New) for the editor. Editor-gated in worker.js: the key costs money.
 * Nothing is cached or stored here (Google's terms allow keeping only the place id).
 * Needs the secret GOOGLE_MAPS_API_KEY.
 *
 *   GET /sites/:slug/google/find?name=&lat=&lon=            ids of the parishes within ~300 m
 *   GET /sites/:slug/google/find?lat=&lon=&nearby=1         what is within 500 m, closest first: churches, or else
 *                                                           places of any type ({ places, fallback }; no `name`)
 *   GET /sites/:slug/google/find?...&names=1                search for `name` near there, closest first
 *   GET /sites/:slug/google/place?id=                       contact details of one place
 *   GET /sites/:slug/google/resolve?url=                    full URL behind a Maps share link
 */
const API = 'https://places.googleapis.com/v1';
const DETAILS = 'id,displayName,formattedAddress,location,nationalPhoneNumber,websiteUri,googleMapsUri';

const NEARBY_RADIUS = 500; // metres: a hard limit, not a preference
const LISTED = 'places.id,places.displayName,places.formattedAddress,places.location';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

const byDistance = (lat, lon) => {
  const east = Math.cos((lat * Math.PI) / 180);
  const far = (p) => (p.location ? Math.hypot(p.location.latitude - lat, (p.location.longitude - lon) * east) : Infinity);
  return (a, b) => far(a) - far(b);
};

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

/** Everything within NEARBY_RADIUS of the point, restricted to `types` when given. */
async function nearby(env, lat, lon, types) {
  const data = await google(env, '/places:searchNearby', LISTED, {
    languageCode: 'es',
    maxResultCount: 20,
    rankPreference: 'DISTANCE',
    ...(types && { includedTypes: types }),
    locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: NEARBY_RADIUS } },
  });
  return data.places || [];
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
    if (!(Math.abs(lat) < 89 && Math.abs(lon) <= 180)) return json({ error: 'bad request' }, 400);
    // Picking by hand: churches within 500 m; only when there are none, anything within 500 m.
    if (q.get('nearby')) {
      let places = await nearby(env, lat, lon, ['church']);
      const fallback = !places.length;
      if (fallback) places = await nearby(env, lat, lon);
      return json({ places: places.sort(byDistance(lat, lon)), fallback });
    }
    if (!name) return json({ error: 'bad request' }, 400);
    // A pasted link: `name` is what it says. The area is only preferred, so nothing is cut off.
    if (q.get('names')) {
      const data = await google(env, '/places:searchText', LISTED, {
        languageCode: 'es', textQuery: name, locationBias: { circle: { center: { latitude: lat, longitude: lon }, radius: NEARBY_RADIUS } },
      });
      return json({ places: (data.places || []).sort(byDistance(lat, lon)) });
    }
    // Automatic matching: a box of ~300 m, and only ids are asked for, which is free.
    const dLat = 0.0027;
    const dLon = dLat / Math.cos((lat * Math.PI) / 180);
    const rectangle = { low: { latitude: lat - dLat, longitude: lon - dLon }, high: { latitude: lat + dLat, longitude: lon + dLon } };
    const data = await google(env, '/places:searchText', 'places.id', { languageCode: 'es', textQuery: 'parroquia', locationRestriction: { rectangle } });
    return json({ places: data.places || [] });
  } catch (e) {
    console.error('[google]', e.message);
    return json({ error: 'google unreachable' }, 502);
  }
}
