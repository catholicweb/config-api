import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleGoogle } from '../../src/google-places.js';

async function find(extra, places = []) {
  const calls = [];
  vi.stubGlobal('fetch', async (url, init) => {
    calls.push({ url: String(url), mask: init.headers['X-Goog-FieldMask'], body: JSON.parse(init.body) });
    return Response.json({ places });
  });
  const url = new URL(`https://api.test/sites/x/google/find?lat=42.7&lon=-1.6&name=Galar${extra}`);
  return { body: await (await handleGoogle({ GOOGLE_MAPS_API_KEY: 'k' }, url)).json(), calls };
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
  it('by hand searches what was typed, favouring 500 m, closest first', async () => {
    const at = (id, latitude) => ({ id, location: { latitude, longitude: -1.6 } });
    const { body, calls } = await find('&names=1', [at('far', 42.71), at('near', 42.7001)]);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.textQuery).toBe('Galar');
    expect(calls[0].body.locationBias.circle.radius).toBe(500);
    expect(calls[0].body.locationRestriction).toBeUndefined();
    expect(body.places.map((p) => p.id)).toEqual(['near', 'far']);
  });
});
