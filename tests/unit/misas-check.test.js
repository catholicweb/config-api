import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadCheck } from '../../src/misas-check.js';
import { misasSection, correctionMailto } from '../../src/misas-report.js';

const now = new Date('2026-12-26T12:00:00Z');
const env = { CONTENT: { get: async () => null } };
const file = {
  ok: true,
  checkedAt: '2026-12-26',
  week: ['2027-01-11', '2027-01-12'],
  places: [{ name: 'Leitza', misasId: '7', web: { '2027-01-11': ['10:00'], '2027-01-12': ['19:00'] }, misas: { '2027-01-11': ['10:00'], '2027-01-12': ['18:30'] } }],
};
const serve = (body, ok = true) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body })));

afterEach(() => vi.unstubAllGlobals());

describe('misas check', () => {
  it('reports only the days that differ', async () => {
    serve(file);
    const r = await loadCheck(env, 'x', now);
    expect(r.places[0].diffs).toEqual([{ date: '2027-01-12', web: ['19:00'], misas: ['18:30'] }]);
    expect(misasSection(r, { siteUrl: r.siteUrl }).html).toContain('Cosas por arreglar');
    expect(decodeURIComponent(correctionMailto('', r.places[0], r.siteUrl))).toContain('aparece 18:30; lo correcto es 19:00');
  });

  it('ignores a missing, failed or old file', async () => {
    serve(file, false);
    expect(await loadCheck(env, 'x', now)).toBeNull();
    serve({ ok: false, checkedAt: '2026-12-26' });
    expect(await loadCheck(env, 'x', now)).toBeNull();
    serve({ ...file, checkedAt: '2026-10-01' });
    expect(await loadCheck(env, 'x', now)).toBeNull();
  });
});
