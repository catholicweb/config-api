import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import handler from '../../src/index.js';
import { createSession, SESSION_TTL_MS, ROTATE_AFTER_MS, ROTATE_GRACE_MS } from '../../src/sessions.js';
import { MockR2, makeCtx, makeTestEnv, seedSiteMarker } from '../helpers/integration.js';

const DAY = 24 * 60 * 60 * 1000;
let env, sent;

const call = (method, path, { token, body } = {}) =>
  handler.fetch(
    new Request(`https://api.parroquia.app${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: body && JSON.stringify(body),
    }),
    env,
    makeCtx(),
  );
const who = async (token) => (await call('GET', '/whoami', { token })).status;
const session = () => createSession(env, { email: 'a@x.es', slug: 'mine' });
const later = (ms) => vi.setSystemTime(Date.now() + ms);

// Ask for a login email and return what was in it.
async function requestLogin() {
  expect((await call('POST', '/auth/request', { body: { email: 'a@x.es' } })).status).toBe(200);
  const { text } = sent.at(-1);
  return { link: /code=([0-9a-f]+)/.exec(text)[1], otp: /editor: (\d{6})/.exec(text)[1] };
}
const typeCode = (code) => call('POST', '/auth/code', { body: { email: 'A@x.es', code } });
const wrong = (otp) => (otp === '000000' ? '111111' : '000000');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const r2 = new MockR2();
  env = await makeTestEnv(r2);
  env.RESEND_API_KEY = 'test';
  await seedSiteMarker(r2, 'mine');
  await r2.seedAuth(env, { emails: { 'a@x.es': ['mine'] }, tokens: {}, magic: {} });
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response('{}');
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('session expiry and rotation', () => {
  it('expires after 30 idle days, and use extends it', async () => {
    const idle = await session();
    const used = await session();
    later(20 * DAY);
    expect(await who(used)).toBe(200);
    later(SESSION_TTL_MS - 19 * DAY);
    expect(await who(used)).toBe(200);
    expect(await who(idle)).toBe(403);
  });

  it('rotates only old sessions, and keeps the old token until the new one is used', async () => {
    const old = await session();
    const refresh = async (token) => (await (await call('POST', '/auth/refresh', { token })).json()).token;
    expect(await refresh(old)).toBe(null);
    later(ROTATE_AFTER_MS + 1);
    await refresh(old); // response lost
    later(2 * DAY);
    expect(await who(old)).toBe(200);
    const next = await refresh(old);
    expect(await who(next)).toBe(200);
    expect(await who(old)).toBe(200); // grace
    expect(await refresh(old)).toBe(null);
    later(ROTATE_GRACE_MS + 1);
    expect(await who(old)).toBe(403);
    expect(await who(next)).toBe(200);
  });

  it('logout ends the session', async () => {
    const token = await session();
    expect((await call('POST', '/auth/logout', { token })).status).toBe(200);
    expect(await who(token)).toBe(403);
  });
});

describe('6-digit login code', () => {
  it('signs in once, and kills the link', async () => {
    const { link, otp } = await requestLogin();
    const res = await typeCode(otp);
    expect(res.status).toBe(200);
    expect(await who((await res.json()).token)).toBe(200);
    expect((await typeCode(otp)).status).toBe(404);
    expect((await call('POST', '/auth/magic', { body: { code: link } })).status).toBe(404);
  });

  it('dies when the link is used', async () => {
    const { link, otp } = await requestLogin();
    expect((await call('POST', '/auth/magic', { body: { code: link } })).status).toBe(200);
    expect((await typeCode(otp)).status).toBe(404);
  });

  it('allows 5 guesses per code and 10 failures a day', async () => {
    let { otp } = await requestLogin();
    for (let i = 0; i < 5; i++) await typeCode(wrong(otp));
    expect((await typeCode(otp)).status).toBe(404);
    ({ otp } = await requestLogin());
    for (let i = 0; i < 5; i++) await typeCode(wrong(otp));
    const last = await requestLogin();
    expect((await typeCode(last.otp)).status).toBe(404);
    expect((await call('POST', '/auth/magic', { body: { code: last.link } })).status).toBe(200); // link unaffected
  });

  it('expires after 15 minutes', async () => {
    const { otp } = await requestLogin();
    later(16 * 60 * 1000);
    expect((await typeCode(otp)).status).toBe(404);
  });
});
