import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleMisas, upstreamUrl } from '../../src/misas-proxy.js';

const at = (path) => new URL(`https://api.parroquia.app${path}`);

afterEach(() => vi.unstubAllGlobals());

describe('misas proxy', () => {
  it('builds only the two allowed calls', () => {
    expect(upstreamUrl(at('/misas/search?lat=42.8&lon=-1.6&offset=20'))).toContain('offset=20&pos=[-1.6,42.8,25000]');
    expect(upstreamUrl(at('/misas/parish?uri=san-nicolas-pamplona'))).toBe('https://misas.org/api/parishbyuri/san-nicolas-pamplona');
    expect(upstreamUrl(at('/misas/parish?uri=../admin'))).toBeNull();
    expect(upstreamUrl(at('/misas/search?lon=-1.6'))).toBeNull();
  });

  it('passes on only the fields the editor uses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ uri: 'x', telephone: '1', updated_ip: '1.2.3.4' }) })));
    const body = await (await handleMisas(at('/misas/parish?uri=x'))).json();
    expect(body.telephone).toBe('1');
    expect(body.updated_ip).toBeUndefined();
  });
});
