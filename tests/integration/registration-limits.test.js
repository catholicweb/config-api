// Limits, closing date, availability and waiting list of event registrations.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import handler from '../../src/worker.js';
import { resetSubscriberTableCache } from '../../src/registration-notify.js';
import { MockR2, makeCtx, makeTestEnv, seedEditor } from '../helpers/integration.js';

function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  // Only the original schema: the worker adds the `choices` column and the waiting list itself.
  sqlite.exec(readFileSync(new URL('../../migrations/0001_registrations.sql', import.meta.url), 'utf8'));
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => wrap(sql), _sqlite: sqlite };
}

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const BUS = { id: 'bus', kind: 'choice', label: 'Bus', options: 'yes, from stop A\nyes, from stop B;3\nno, by car;2\nmaybe' };
let counter = 0;

async function setup(event = {}) {
  resetSubscriberTableCache();
  const r2 = new MockR2();
  const env = await makeTestEnv(r2);
  env.REGDB = makeD1();
  env.REG_KEY = KEY;
  env.TURNSTILE_SECRET = 'ts-secret';
  env.RESEND_API_KEY = 're_test';
  await r2.put('demo/config.json', JSON.stringify({
    calendar: { events: { list: [{ id: 'camp', type: 'camp', registration: true, customFields: [BUS], ...event }] } },
    'event-types': { list: [{ id: 'camp', defaults: {} }] },
  }), { httpMetadata: { contentType: 'application/json' } });
  return { r2, env, ctx: makeCtx() };
}

beforeEach(() => {
  vi.stubGlobal('fetch', async (url) => {
    if (String(url).includes('turnstile')) return Response.json({ success: true, action: 'register', hostname: 'demo.parroquia.app' });
    if (String(url).includes('resend')) return Response.json({ id: 'x' });
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

const call = (env, ctx, method, path, body, headers = {}) =>
  handler.fetch(
    new Request(`https://api.parroquia.app${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    ctx,
  );

const reg = (over = {}) => ({
  site: 'demo', event: 'camp', eventLabel: 'Camp', name: 'Ana', phone: '+34 600 111 222',
  email: `p${++counter}@example.com`, people: 1, consent: true, turnstile: 'tok', extra: [{ id: 'bus', label: 'Bus', value: 'maybe' }], ...over,
});
const bus = (value) => [{ id: 'bus', label: 'Bus', value }];

describe('option limits', () => {
  it('a group limit adds its options together (A + B <= 3)', async () => {
    const { env, ctx } = await setup();
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 2, extra: bus('yes, from stop A') }))).status).toBe(201);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('yes, from stop B') }))).status).toBe(201);
    const res = await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('yes, from stop A') }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('full');
    expect(body.availability.options.bus['yes, from stop A']).toEqual({ left: 0, full: true });
    // the other group is independent
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 2, extra: bus('no, by car') }))).status).toBe(201);
  });

  it('counts people, not registrations: a group of 3 does not fit in the last 2 places', async () => {
    const { env, ctx } = await setup();
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car') }))).status).toBe(201);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 2, extra: bus('no, by car') }))).status).toBe(409);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car') }))).status).toBe(201);
  });

  it('rejects an answer that is not one of the options, and ignores a stray ;limit', async () => {
    const { env, ctx } = await setup();
    expect((await call(env, ctx, 'POST', '/api/register', reg({ extra: bus('teleport') }))).status).toBe(400);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ extra: bus('no, by car;2') }))).status).toBe(201);
    const av = await (await call(env, ctx, 'GET', '/api/register/availability?site=demo&event=camp')).json();
    expect(av.options.bus['no, by car'].left).toBe(1);
  });

  it('the overall maximum of people applies to every registration', async () => {
    const { env, ctx } = await setup({ registrationMax: 4, customFields: [] });
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 3 }))).status).toBe(201);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 2 }))).status).toBe(409);
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 1 }))).status).toBe(201);
    const av = await (await call(env, ctx, 'GET', '/api/register/availability?site=demo&event=camp')).json();
    expect(av).toMatchObject({ max: 4, taken: 4, left: 0, closed: null });
  });

  it('rows created before the limits existed are counted too', async () => {
    const { env, ctx } = await setup({ customFields: [] }); // no limited question yet
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 3, extra: bus('yes, from stop A') }))).status).toBe(201);
    // the organizer adds the limited question afterwards
    await env.CONTENT.put('demo/config.json', JSON.stringify({
      calendar: { events: { list: [{ id: 'camp', type: 'camp', registration: true, customFields: [BUS] }] } },
    }));
    const res = await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('yes, from stop B') }));
    expect(res.status).toBe(409); // A + B already at 3
  });
});

describe('closing works like a full event: only the waiting list', () => {
  it('max 0 refuses a normal registration but takes the waiting list', async () => {
    const { env, ctx } = await setup({ registrationMax: 0 });
    const res = await call(env, ctx, 'POST', '/api/register', reg());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('closed');
    expect((await call(env, ctx, 'POST', '/api/register', reg({ waitlist: true }))).status).toBe(201);
  });
  it('a past end date does the same; a future one does not', async () => {
    const past = await setup({ registrationEnd: '2020-01-01' });
    const res = await call(past.env, past.ctx, 'POST', '/api/register', reg());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('ended');
    expect((await call(past.env, past.ctx, 'POST', '/api/register', reg({ waitlist: true }))).status).toBe(201);
    const future = await setup({ registrationEnd: '2999-01-01' });
    expect((await call(future.env, future.ctx, 'POST', '/api/register', reg())).status).toBe(201);
  });
  it('an event that is not in the config is never limited', async () => {
    const { env, ctx } = await setup({ registrationMax: 0 });
    expect((await call(env, ctx, 'POST', '/api/register', reg({ event: 'imported-slug' }))).status).toBe(201);
  });
});

describe('every extra question is required', () => {
  const NOTE = { id: 'note', kind: 'text', label: 'Nota' };
  const OK = { id: 'ok', kind: 'checkbox', label: 'Acepto' };
  const answers = (over = {}) => [{ id: 'bus', label: 'Bus', value: 'maybe' }, { id: 'note', label: 'Nota', value: 'hola' }, { id: 'ok', label: 'Acepto', value: false }].map((a) => (a.id in over ? { ...a, value: over[a.id] } : a));

  it('refuses a registration with a missing or blank answer (checkbox: unticked is an answer)', async () => {
    const { env, ctx } = await setup({ customFields: [BUS, NOTE, OK] });
    const post = (extra) => call(env, ctx, 'POST', '/api/register', reg({ extra }));
    expect((await post(answers())).status).toBe(201); // unticked checkbox counts
    expect((await post(answers({ note: '  ' }))).status).toBe(400);
    expect((await post(answers({ bus: '' }))).status).toBe(400);
    expect((await post(answers().filter((a) => a.id !== 'ok'))).status).toBe(400);
    expect((await post(undefined)).status).toBe(400); // reg() default has only the bus answer
    const body = await (await post(answers({ note: '' }))).json();
    expect(body).toMatchObject({ code: 'required' });
    expect(body.error).toContain('Nota');
  });

  it('also applies to the waiting list', async () => {
    const { env, ctx } = await setup({ customFields: [BUS, NOTE] });
    expect((await call(env, ctx, 'POST', '/api/register', reg({ waitlist: true, extra: bus('maybe') }))).status).toBe(400);
  });
});

describe('editing a registration', () => {
  async function created(r2, env, ctx, over) {
    const res = await call(env, ctx, 'POST', '/api/register', reg(over));
    const { id } = await res.json();
    // the visitor's secret is only in the email: use an editor-issued token instead
    const { token } = await seedEditor(r2, env, 'ed@example.com', 'demo');
    const link = await (await call(env, ctx, 'GET', `/sites/demo/registrations/${id}/edit-link`, null, { Authorization: `Bearer ${token}` })).json();
    return { id, k: new URL(link.link).searchParams.get('edit').split('.')[1], token };
  }

  it('an editor can go over a limit; the stored option follows', async () => {
    const { r2, env, ctx } = await setup();
    await call(env, ctx, 'POST', '/api/register', reg({ people: 2, extra: bus('no, by car') })); // car full
    const { id, k } = await created(r2, env, ctx, { people: 1, extra: bus('yes, from stop A') });
    const put = await call(env, ctx, 'PUT', `/api/register/${id}`, { k, name: 'Ana', phone: '+34 600 111 222', email: 'a@example.com', people: 1, extra: bus('no, by car') });
    expect(put.status).toBe(200); // k is an editor token (viaEditor): allowed
    const av = await (await call(env, ctx, 'GET', '/api/register/availability?site=demo&event=camp')).json();
    expect(av.options.bus['no, by car'].left).toBe(0);
    expect(av.options.bus['yes, from stop A'].left).toBe(3);
  });
});

describe('a visitor editing their own registration', () => {
  it('is blocked when it takes more places than are free, allowed when it takes no more', async () => {
    const { env, ctx } = await setup();
    const mails = [];
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).includes('turnstile')) return Response.json({ success: true, action: 'register', hostname: 'demo.parroquia.app' });
      if (String(url).includes('resend')) { mails.push(JSON.parse(init.body)); return Response.json({ id: 'x' }); }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mine = await (await call(env, ctx, 'POST', '/api/register', reg({ email: 'me@example.com', people: 1, extra: bus('no, by car') }))).json();
    await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car') })); // car: 2 of 2 taken
    const [, , secret] = mails.find((m) => m.to === 'me@example.com').text.match(/edit=([0-9a-f]{32})\.([0-9a-f]{64})/);
    const put = (people, name = 'Ana') =>
      call(env, ctx, 'PUT', `/api/register/${mine.id}`, { k: secret, name, phone: '+34 600 111 222', email: 'me@example.com', people, extra: bus('no, by car') });
    expect((await put(2)).status).toBe(409); // one more person than there is room for
    expect((await put(1, 'Ana María')).status).toBe(200); // same head count: allowed even though the option is full
    expect((await call(env, ctx, 'DELETE', `/api/register/${mine.id}?k=${secret}`)).status).toBe(200); // cancelling frees the place
    const av = await (await call(env, ctx, 'GET', '/api/register/availability?site=demo&event=camp')).json();
    expect(av.options.bus['no, by car'].left).toBe(1);
  });
});

describe('waiting list (a registration with a flag)', () => {
  async function mails() {
    const sent = [];
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).includes('turnstile')) return Response.json({ success: true, action: 'register', hostname: 'demo.parroquia.app' });
      if (String(url).includes('resend')) { sent.push(JSON.parse(init.body)); return Response.json({ id: 'x' }); }
      throw new Error(`unexpected fetch ${url}`);
    });
    return sent;
  }
  const avail = async (env, ctx) => (await call(env, ctx, 'GET', '/api/register/availability?site=demo&event=camp')).json();
  const list = async (env, ctx, token) =>
    (await call(env, ctx, 'GET', '/sites/demo/registrations', null, { Authorization: `Bearer ${token}` })).json();

  it('takes no place, bypasses the limits and is not counted anywhere', async () => {
    const { r2, env, ctx } = await setup();
    await call(env, ctx, 'POST', '/api/register', reg({ people: 2, extra: bus('no, by car') })); // car full
    expect((await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car') }))).status).toBe(409);
    const res = await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car'), waitlist: true }));
    expect(res.status).toBe(201);
    expect((await avail(env, ctx)).options.bus['no, by car'].left).toBe(0); // still 2 of 2, not 3
    const { token } = await seedEditor(r2, env, 'ed@example.com', 'demo');
    const out = await list(env, ctx, token);
    expect(out).toMatchObject({ total: 2, waitlisted: 1, people: 2 });
    expect(out.registrations.map((r) => r.waitlist)).toEqual([false, true]);
  });

  it('the visitor is told the place is not reserved', async () => {
    const { env, ctx } = await setup();
    const sent = await mails();
    await call(env, ctx, 'POST', '/api/register', reg({ email: 'luis@example.com', waitlist: true }));
    const m = sent.find((x) => x.to === 'luis@example.com');
    expect(m.subject).toMatch(/Lista de espera|Waiting list/);
    expect(m.text).toMatch(/NO EST\u00c1 RESERVADA|NOT RESERVED/);
  });

  it('a plain edit keeps them on the list; an editor can take them off; then the place counts', async () => {
    const { r2, env, ctx } = await setup();
    const sent = await mails();
    const mine = await (await call(env, ctx, 'POST', '/api/register', reg({ email: 'luis@example.com', people: 2, extra: bus('no, by car'), waitlist: true }))).json();
    const [, , secret] = sent.find((x) => x.to === 'luis@example.com').text.match(/edit=([0-9a-f]{32})\.([0-9a-f]{64})/);
    const body = (over) => ({ name: 'Luis', phone: '+34 600 111 222', email: 'luis@example.com', people: 2, extra: bus('no, by car'), ...over });
    // the visitor's own link can edit without leaving the list
    expect((await call(env, ctx, 'PUT', `/api/register/${mine.id}`, { k: secret, ...body({ people: 1 }) })).status).toBe(200);
    const got = await (await call(env, ctx, 'GET', `/api/register/${mine.id}?k=${secret}`)).json();
    expect(got).toMatchObject({ waitlist: true, editor: false, people: 1 });
    expect((await avail(env, ctx)).options.bus['no, by car'].left).toBe(2);
    // the editor's edit link can
    const { token } = await seedEditor(r2, env, 'ed@example.com', 'demo');
    const link = await (await call(env, ctx, 'GET', `/sites/demo/registrations/${mine.id}/edit-link`, null, { Authorization: `Bearer ${token}` })).json();
    const k = new URL(link.link).searchParams.get('edit').split('.')[1];
    expect(await (await call(env, ctx, 'GET', `/api/register/${mine.id}?k=${k}`)).json()).toMatchObject({ waitlist: true, editor: true });
    expect((await call(env, ctx, 'PUT', `/api/register/${mine.id}`, { k, ...body({ people: 1 }), waitlist: false })).status).toBe(200);
    expect((await avail(env, ctx)).options.bus['no, by car'].left).toBe(1);
    expect((await list(env, ctx, token)).waitlisted).toBe(0);
  });

  it('a visitor on the list can take their place with their own link, only if there is room', async () => {
    const { env, ctx } = await setup();
    const sent = await mails();
    const mine = await (await call(env, ctx, 'POST', '/api/register', reg({ email: 'luis@example.com', people: 2, extra: bus('no, by car'), waitlist: true }))).json();
    const [, , secret] = sent.find((x) => x.to === 'luis@example.com').text.match(/edit=([0-9a-f]{32})\.([0-9a-f]{64})/);
    const put = (waitlist) => call(env, ctx, 'PUT', `/api/register/${mine.id}`, { k: secret, name: 'Luis', phone: '+34 600 111 222', email: 'luis@example.com', people: 2, extra: bus('no, by car'), ...(waitlist === undefined ? {} : { waitlist }) });
    await call(env, ctx, 'POST', '/api/register', reg({ people: 1, extra: bus('no, by car') })); // car: 1 of 2 taken, 1 left
    const refused = await put(false);
    expect(refused.status).toBe(409); // 2 people do not fit in 1 place
    expect((await refused.json()).code).toBe('full');
    expect((await put(undefined)).status).toBe(200); // a plain edit keeps them on the list
    expect(await (await call(env, ctx, 'GET', `/api/register/${mine.id}?k=${secret}`)).json()).toMatchObject({ waitlist: true });
    // fewer people fit: the visitor confirms their own place
    const one = await call(env, ctx, 'PUT', `/api/register/${mine.id}`, { k: secret, name: 'Luis', phone: '+34 600 111 222', email: 'luis@example.com', people: 1, extra: bus('no, by car'), waitlist: false });
    expect(one.status).toBe(200);
    expect(await (await call(env, ctx, 'GET', `/api/register/${mine.id}?k=${secret}`)).json()).toMatchObject({ waitlist: false });
    expect((await avail(env, ctx)).options.bus['no, by car'].left).toBe(0);
  });
});
