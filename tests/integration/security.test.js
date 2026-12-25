// Regression tests for the security review fixes.
import { describe, it, expect, vi } from 'vitest';
import handler, { sha256Hex } from '../../src/index.js';
import { register, authorizeGet } from '../../src/mcp-oauth.js';
import { MockR2, makeCtx, makeTestEnv, seedSiteMarker } from '../helpers/integration.js';
import { makeD1 } from '../helpers/d1.js';

const TOKEN = 'a'.repeat(64);
const ADMIN = 'admin-token';

async function setup() {
  const r2 = new MockR2();
  const env = await makeTestEnv(r2, ADMIN);
  await seedSiteMarker(r2, 'mine');
  await seedSiteMarker(r2, 'theirs');
  await r2.seedAuth(env, {
    emails: { 'bad@x.es': ['mine'], 'victim@x.es': ['theirs'] },
    tokens: { [await sha256Hex(TOKEN)]: { slug: 'mine', email: 'bad@x.es' } },
    magic: {},
  });
  return { r2, env };
}

const call = (env, method, path, token, body) =>
  handler.fetch(
    new Request(`https://api.parroquia.app${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      body: body && JSON.stringify(body),
    }),
    env,
    makeCtx(),
  );

const registerClient = (env, uri) =>
  register(env, new Request('https://api.parroquia.app/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [uri] }) }));

describe('security regressions', () => {
  it('changing an email never moves a session to another account', async () => {
    const { env } = await setup();
    const res = await call(env, 'PATCH', '/sites/mine/editors', TOKEN, { from: 'bad@x.es', to: 'victim@x.es' });
    expect(res.status).toBe(200);
    expect((await call(env, 'GET', '/sites/theirs/editors', TOKEN)).status).toBe(403);
    expect((await call(env, 'GET', '/sites/mine/editors', TOKEN)).status).toBe(403);
  });

  it('does not log the magic link', async () => {
    const { env } = await setup();
    env.RESEND_API_KEY = 'test';
    const log = vi.spyOn(console, 'log');
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await call(env, 'POST', '/sites/mine/editors', TOKEN, { email: 'new@x.es' });
      expect(fetchMock).toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' ')).not.toContain('code=');
    } finally {
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });

  it('client registration does not grow the credential row and rejects long URIs', async () => {
    const { env } = await setup();
    const row = () => env.AUTHDB.prepare('SELECT blob FROM auth_state WHERE id = 1').first();
    const before = (await row()).blob;
    expect((await registerClient(env, `https://e.com/${'a'.repeat(600)}`)).status).toBe(400);
    const ok = await registerClient(env, 'https://e.com/cb');
    expect(ok.status).toBe(201);
    expect((await row()).blob).toBe(before);
    const { client_id } = await ok.json();
    const page = await authorizeGet(env, new Request(`https://api.parroquia.app/oauth/authorize?client_id=${client_id}&response_type=code&code_challenge=x&code_challenge_method=S256`));
    expect(page.status).toBe(200);
  });

  it('deleting a site removes its registrations and subscribers only', async () => {
    const { env } = await setup();
    env.REGDB = makeD1();
    env.REGDB._sqlite.exec('CREATE TABLE registration_subscribers (site TEXT, email_hmac TEXT)');
    for (const site of ['mine', 'theirs']) {
      env.REGDB._sqlite.prepare("INSERT INTO registrations (id, site, event_key, people, email_hmac, secret_hash, iv, data, created_at, updated_at) VALUES (?, ?, 'e', 1, 'm', 's', 'i', 'd', 1, 1)").run(site, site);
      env.REGDB._sqlite.prepare('INSERT INTO registration_subscribers VALUES (?, ?)').run(site, 'm');
    }
    expect((await call(env, 'DELETE', '/sites/mine', ADMIN)).status).toBe(200);
    for (const table of ['registrations', 'registration_subscribers']) {
      expect(env.REGDB._sqlite.prepare(`SELECT site FROM ${table}`).all().map((r) => r.site)).toEqual(['theirs']);
    }
  });
});
