import { describe, it, expect } from 'vitest';
import {
  parseOption, parseOptions, optionGroups, registrationRules, closedReason, chosenOptions, hasUnknownOption, capacityWhere, madridToday,
} from '../../src/registration-limits.js';

describe('option limits (`Label;N`)', () => {
  it('parses a trailing ;number as the limit', () => {
    expect(parseOption('Size M;45')).toEqual({ label: 'Size M', limit: 45 });
    expect(parseOption('  Size M ; 45 ')).toEqual({ label: 'Size M', limit: 45 });
    expect(parseOption('Size M')).toEqual({ label: 'Size M', limit: null });
    expect(parseOption('Pasta; sin gluten')).toEqual({ label: 'Pasta; sin gluten', limit: null });
    expect(parseOption('Closed;0')).toEqual({ label: 'Closed', limit: 0 });
  });

  it('a limit closes the group of the options above it (switch/case)', () => {
    const opts = parseOptions('yes, from stop A\nyes, from stop B;45\nno, by car;30\nmaybe');
    expect(optionGroups(opts)).toEqual([
      { labels: ['yes, from stop A', 'yes, from stop B'], limit: 45 },
      { labels: ['no, by car'], limit: 30 },
    ]); // "maybe" has no limit below it: unlimited
  });
});

const cfg = (event = {}, defaults = {}) => ({
  calendar: { events: { list: [{ id: 'ev1', type: 'camp', registration: true, ...event }] } },
  'event-types': { list: [{ id: 'Camp', defaults }] },
});
const field = { id: 'bus', kind: 'choice', label: 'Bus', options: 'A\nB;45\ncar;30' };

describe('registrationRules', () => {
  it('is null for an event that is not in the config', () => {
    expect(registrationRules(cfg(), 'other')).toBeNull();
  });
  it('reads max, end date and option groups (event over type defaults)', () => {
    const r = registrationRules(cfg({ registrationMax: 60 }, { customFields: [field], registrationEnd: '2026-12-20' }), 'ev1');
    expect(r.max).toBe(60);
    expect(r.end).toBe('2026-12-20');
    expect(r.groups).toEqual([
      { field: 'bus', labels: ['A', 'B'], limit: 45 },
      { field: 'bus', labels: ['car'], limit: 30 },
    ]);
    expect(r.limited.get('bus')).toEqual(['A', 'B', 'car']);
  });
  it('treats empty max as unlimited and 0 as closed', () => {
    expect(registrationRules(cfg({ registrationMax: '' }), 'ev1').max).toBeNull();
    const zero = registrationRules(cfg({ registrationMax: 0 }), 'ev1');
    expect(zero.max).toBe(0);
    expect(closedReason(zero)).toBe('closed');
  });
  it('closes after the end date (Spain time)', () => {
    const r = registrationRules(cfg({ registrationEnd: '2026-12-20' }), 'ev1');
    expect(closedReason(r, Date.parse('2026-12-20T22:30:00Z'))).toBe(null); // 23:30 in Madrid: still open
    expect(closedReason(r, Date.parse('2026-12-20T23:30:00Z'))).toBe('ended'); // 00:30 on the 21st
    expect(madridToday(Date.parse('2026-12-20T23:30:00Z'))).toBe('2026-12-21');
  });
});

describe('chosen options and capacity clause', () => {
  const rules = registrationRules(cfg({ registrationMax: 60 }, { customFields: [field] }), 'ev1');
  const extra = [{ id: 'bus', label: 'Bus', value: 'B' }];

  it('keeps only answers that are options of a limited question', () => {
    expect(chosenOptions(extra, rules)).toEqual({ bus: 'B' });
    expect(chosenOptions([{ id: 'bus', value: 'Z' }], rules)).toEqual({});
    expect(hasUnknownOption([{ id: 'bus', value: 'Z' }], rules)).toBe(true);
    expect(hasUnknownOption(extra, rules)).toBe(false);
  });

  it('a new registration checks the overall max and the group of its option', () => {
    const { where, binds } = capacityWhere({ site: 's', eventKey: 'ev1', people: 3, rules, chosen: { bus: 'B' } });
    expect(where.match(/ \+ \? <= \?/g)).toHaveLength(2);
    expect(binds).toContain(60);
    expect(binds).toContain(45);
    expect(binds).not.toContain(30);
  });

  it('no clause without limits that apply', () => {
    expect(capacityWhere({ site: 's', eventKey: 'ev1', people: 3, rules: registrationRules(cfg(), 'ev1'), chosen: {} }).where).toBe('');
  });

  it('an edit that takes no more places is not checked', () => {
    const same = capacityWhere({ site: 's', eventKey: 'ev1', selfId: 'x', people: 3, rules, chosen: { bus: 'B' }, prev: { people: 3, chosen: { bus: 'B' } } });
    expect(same.where).toBe('');
    const more = capacityWhere({ site: 's', eventKey: 'ev1', selfId: 'x', people: 4, rules, chosen: { bus: 'B' }, prev: { people: 3, chosen: { bus: 'B' } } });
    expect(more.where).not.toBe('');
    const moved = capacityWhere({ site: 's', eventKey: 'ev1', selfId: 'x', people: 3, rules, chosen: { bus: 'car' }, prev: { people: 3, chosen: { bus: 'B' } } });
    expect(moved.binds).toContain(30); // moving into another group is checked against that group
    expect(moved.binds).not.toContain(60); // ...but the overall max is not (same head count)
  });
});
