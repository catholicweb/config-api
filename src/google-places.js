/**
 * Google Places (New) for the editor. Editor-gated in worker.js: the key costs money.
 * Nothing is cached or stored here (Google's terms allow keeping only the place id).
 * Needs the secret GOOGLE_MAPS_API_KEY.
 *
 *   GET /sites/:slug/google/find?name=&lat=&lon=[&names=1]  places of that name within ~150 m
 *   GET /sites/:slug/google/place?id=                       contact details of one place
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

export async function handleGoogle(env, url) {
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
    const dLat = 0.00135;
    const dLon = dLat / Math.cos((lat * Math.PI) / 180);
    // Ids alone are free; names (for picking by hand) are a paid call.
    const mask = q.get('names') ? 'places.id,places.displayName,places.formattedAddress' : 'places.id';
    const data = await google(env, '/places:searchText', mask, {
      textQuery: name,
      // Not villages, streets or businesses with the same name.
      includedType: 'church',
      strictTypeFiltering: true,
      languageCode: 'es',
      locationRestriction: { rectangle: { low: { latitude: lat - dLat, longitude: lon - dLon }, high: { latitude: lat + dLat, longitude: lon + dLon } } },
    });
    return json({ places: data.places || [] });
  } catch (e) {
    console.error('[google]', e.message);
    return json({ error: 'google unreachable' }, 502);
  }
}
