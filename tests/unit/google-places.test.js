import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleGoogle } from '../../src/google-places.js';

// `answers` is what Google says to each call in turn (the last one repeats).
async function find(extra, answers = [], query = 'name=Galar') {
  const calls = [];
  const queue = Array.isArray(answers[0]) ? [...answers] : [answers];
  vi.stubGlobal('fetch', async (url, init) => {
    calls.push({ url: String(url), mask: init.headers['X-Goog-FieldMask'], body: JSON.parse(init.body) });
    return Response.json({ places: queue.length > 1 ? queue.shift() : queue[0] });
  });
  const url = new URL(`https://api.test/sites/x/google/find?lat=42.7&lon=-1.6&${query}${extra}`);
  const res = await handleGoogle({ GOOGLE_MAPS_API_KEY: 'k' }, url);
  return { body: await res.json(), status: res.status, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe('google find', () => {
  it('matches automatically with one free, ids-only search for parishes within 300 m', async () => {
    const { body, calls } = await find('', [{ id: 'a' }]);
    expect(body.places).toEqual([{ id: 'a' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].mask).toBe('places.id');
    expect(calls[0].body.textQuery).toBe('parroquia');
    const { low, high } = calls[0].body.locationRestriction.rectangle;
    expect((high.latitude - low.latitude) * 111_000 / 2).toBeCloseTo(300, -1);
  });
  it('nearby lists churches within 500 m, closest first, with no name needed', async () => {
    const at = (id, latitude) => ({ id, location: { latitude, longitude: -1.6 } });
    const { body, calls } = await find('&nearby=1', [at('far', 42.703), at('near', 42.7001)], '');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(':searchNearby');
    expect(calls[0].body.includedTypes).toEqual(['church']);
    expect(calls[0].body.locationRestriction.circle).toEqual({ center: { latitude: 42.7, longitude: -1.6 }, radius: 500 });
    expect(body).toEqual({ places: [at('near', 42.7001), at('far', 42.703)], fallback: false });
  });
  it('nearby falls back to places of any type, still within 500 m, only when there is no church', async () => {
    const { body, calls } = await find('&nearby=1', [[], [{ id: 'shop' }]], '');
    expect(calls).toHaveLength(2);
    expect(calls[1].body.includedTypes).toBeUndefined();
    expect(calls[1].body.locationRestriction.circle.radius).toBe(500);
    expect(body).toEqual({ places: [{ id: 'shop' }], fallback: true });
  });
  it('nearby needs coordinates', async () => {
    const url = new URL('https://api.test/sites/x/google/find?nearby=1');
    expect((await handleGoogle({ GOOGLE_MAPS_API_KEY: 'k' }, url)).status).toBe(400);
  });
  it('a pasted link searches its name, favouring 500 m, closest first', async () => {
    const at = (id, latitude) => ({ id, location: { latitude, longitude: -1.6 } });
    const { body, calls } = await find('&names=1', [at('far', 42.71), at('near', 42.7001)]);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.textQuery).toBe('Galar');
    expect(calls[0].body.locationBias.circle.radius).toBe(500);
    expect(calls[0].body.locationRestriction).toBeUndefined();
    expect(body.places.map((p) => p.id)).toEqual(['near', 'far']);
  });
});
