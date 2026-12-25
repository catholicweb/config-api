import { describe, it, expect, vi, afterEach } from 'vitest';
import { ordinaryWeek, massEvents, occursOn, matchParish, compareSite } from '../../src/misas-check.js';
import { misasSection, correctionMailto } from '../../src/misas-report.js';

const now = new Date('2026-12-26T12:00:00Z');
const config = {
  info: { places: [{ id: 'a', name: 'Leitza', geo: '43.0806, -1.9153' }] },
  'event-types': { list: [{ id: 'mass', defaults: { times: ['12:00'] } }] },
  calendar: { events: { list: [
    { type: 'mass', location: 'a', rrule: ['su'], times: '' },
    { type: 'mass', location: 'a', rrule: ['tu'], times: ['19.00'] },
  ] } },
};
const parish = (time) => ({ id: 7, name: 'San Miguel', lat: 43.0807, long: -1.9153, mass: [{ time }] });
const answer = (byDate) => vi.fn(async (url) => ({ ok: true, json: async () => ({ morg: { data: byDate[new URL(url).searchParams.get('date')] || [] } }) }));

afterEach(() => vi.unstubAllGlobals());

describe('misas check', () => {
  it('picks a week without holidays', () => {
    expect(ordinaryWeek(now)[0]).toBe('2027-01-11');
    expect(ordinaryWeek(new Date('2027-03-19T12:00:00Z'))[0]).toBe('2027-04-05');
  });

  it('expands recurring events with week and exceptions', () => {
    const [ev] = massEvents({ calendar: { events: { list: [{ type: 'mass', rrule: ['su', 'WEEK2'], times: ['10:00'], except: ['14/02/2027'] }] } } }, now);
    expect(occursOn(ev, '2027-01-10')).toBe(true);
    expect(occursOn(ev, '2027-01-17')).toBe(false);
    expect(occursOn(ev, '2027-02-14')).toBe(false);
  });

  it('does not guess between two close parishes', () => {
    const place = { name: 'Leitza', pos: { lat: 43.0806, lon: -1.9153 } };
    expect(matchParish(place, [parish('12:00'), { ...parish('12:00'), id: 8 }])).toBeNull();
    expect(matchParish({ ...place, misasId: '8' }, [parish('1'), { ...parish('1'), id: 8 }]).id).toBe(8);
  });

  it('reports only the days that differ', async () => {
    vi.stubGlobal('fetch', answer({ '2027-01-17': [parish('12:00')], '2027-01-12': [parish('18:30')] }));
    const r = await compareSite({}, config, now);
    expect(r.places[0].diffs).toEqual([{ date: '2027-01-12', web: ['19:00'], misas: ['18:30'] }]);
    const s = misasSection(r, { email: '', siteUrl: 'https://x.parroquia.app' });
    expect(s.html).toContain('Cosas por arreglar');
    expect(decodeURIComponent(correctionMailto('', r.places[0], 'u'))).toContain('aparece 18:30; lo correcto es 19:00');
  });

  it('fails instead of reporting when misas.org cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));
    await expect(compareSite({}, config, now)).rejects.toThrow('500');
  });

  it('skips sites whose masses come from an external calendar', async () => {
    const imported = { ...config, 'event-types': { list: [{ id: 'mass', calendar: 'x@group.calendar.google.com' }] } };
    expect(await compareSite({}, imported, now)).toEqual({ skipped: 'imported calendar' });
  });
});
