import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleGoogle } from '../../src/google-places.js';

const church = (id, name, types = ['church', 'place_of_worship']) => ({ id, displayName: { text: name }, types });

// `answers` maps each textQuery to the places Google would return.
async function find(name, answers) {
  const asked = [];
  vi.stubGlobal('fetch', async (_url, init) => {
    const { textQuery, includedType } = JSON.parse(init.body);
    asked.push(includedType ? `${textQuery}:${includedType}` : textQuery);
    return Response.json({ places: answers[textQuery] });
  });
  const url = new URL(`https://api.test/sites/x/google/find?lat=42.7&lon=-1.6&name=${encodeURIComponent(name)}`);
  const body = await (await handleGoogle({ GOOGLE_MAPS_API_KEY: 'k' }, url)).json();
  return { ids: body.places.map((p) => p.id), asked };
}

afterEach(() => vi.unstubAllGlobals());

describe('automatic matching', () => {
  it('takes the only temple, whatever its name and even if not classed as church', async () => {
    const r = await find('Galar', { iglesia: [church('a', 'San Pedro', ['place_of_worship'])] });
    expect(r).toEqual({ ids: ['a'], asked: ['iglesia'] });
  });
  it('ignores what is not a temple and tries the other words', async () => {
    const r = await find('Galar', { iglesia: [church('v', 'Galar', ['locality'])], parroquia: [], ermita: [church('e', 'Ermita')] });
    expect(r).toEqual({ ids: ['e'], asked: ['iglesia', 'parroquia', 'ermita'] });
  });
  it('tells several apart by a distinctive word, or leaves the choice', async () => {
    const two = { iglesia: [church('a', 'Iglesia de San Pedro'), church('b', 'Ermita de San Blas')] };
    expect((await find('San Blas', two)).ids).toEqual(['b']);
    expect((await find('Galar', two)).ids).toEqual(['a', 'b']);
  });
  it('gives nothing when there is no temple', async () => {
    expect((await find('Galar', { iglesia: [], parroquia: [], ermita: [] })).ids).toEqual([]);
  });
});
