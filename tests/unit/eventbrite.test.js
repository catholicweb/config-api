import { describe, it, expect, vi, afterEach } from 'vitest';
import { syncEventbrite, desiredListings, madridToUtc, townOf } from '../../src/eventbrite.js';
import { makeD1 } from '../helpers/d1.js';

const config = () => ({
  title: 'Parroquia',
  'event-types': { list: [{ id: 'talk', defaults: { eventbrite: true, location: ['c'], times: ['19:00'] } }] },
  info: { places: [{ id: 'c', name: 'Iglesia', geo: '42.1, -1.6', address: 'C. Mayor, 1, 31500 Tudela, Navarra, España' }] },
  calendar: { events: { list: [{ id: 'a', type: 'talk', title: 'Charla', date: ['2099-07-01'], location: [] }] } },
});

afterEach(() => vi.unstubAllGlobals());

describe('eventbrite', () => {
  it('converts Spanish time, summer and winter', () => {
    expect(new Date(madridToUtc('2027-07-01', 19, 0)).toISOString()).toBe('2027-07-01T17:00:00.000Z');
    expect(new Date(madridToUtc('2027-01-01', 19, 0)).toISOString()).toBe('2027-01-01T18:00:00.000Z');
  });

  it('reads the town from an address', () => {
    expect(townOf('C. Mayor, 1, 31500 Tudela, Navarra, España')).toEqual({ city: 'Tudela', postal_code: '31500' });
    expect(townOf('Plaza Vieja, 2, Lesaka')).toEqual({ city: 'Lesaka' });
    expect(townOf('Calle Mayor')).toBeNull();
  });

  it('reads type defaults and applies the skip rules', () => {
    const count = (extra) => {
      const cfg = config();
      Object.assign(cfg.calendar.events.list[0], extra);
      return desiredListings(cfg).length;
    };
    expect(count({})).toBe(1);
    expect(count({ eventbrite: null })).toBe(1);
    expect(count({ eventbrite: false })).toBe(0);
    expect(count({ rrule: ['never'] })).toBe(1);
    expect(count({ rrule: ['mo'] })).toBe(0);
    expect(count({ registration: true })).toBe(1);
    expect(count({ registration: true, registrationMax: 0 })).toBe(0);
    expect(count({ date: ['2000-01-01'] })).toBe(0);
  });

  it('creates once, resumes a failed publish, updates, unpublishes', async () => {
    let cfg = config();
    let failPublish = true;
    let n = 0;
    const calls = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (url) => {
      const path = url.split('/v3')[1];
      calls.push(path.replace(/\d+/g, 'N'));
      if (failPublish && path.endsWith('/publish/')) return Response.json({}, { status: 400 });
      return Response.json({ id: ++n });
    });
    const env = {
      EVENTBRITE_TOKEN: 't',
      EVENTBRITE_ORG_ID: '1',
      REGDB: makeD1(),
      CONTENT: { get: async () => ({ text: async () => JSON.stringify(cfg) }) },
    };
    const run = async () => {
      calls.length = 0;
      await syncEventbrite(env, 's');
      return calls;
    };

    expect(await run()).toHaveLength(5); // organizer, venue, event, ticket, publish
    failPublish = false;
    expect(await run()).toEqual(['/events/N/publish/']);
    expect(await run()).toEqual([]);
    cfg.calendar.events.list[0].date = ['2099-07-02'];
    expect(await run()).toEqual(['/events/N/']);
    cfg.calendar.events.list[0].eventbrite = false;
    expect(await run()).toEqual(['/events/N/unpublish/']);
  });
});
