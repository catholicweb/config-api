import { describe, it, expect, vi, afterEach } from 'vitest';
import { syncEventbrite, desiredListings, madridToUtc, townOf, mdToHtml } from '../../src/eventbrite.js';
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
    expect(townOf('C. Mayor, 1, 31500 Tudela, Navarra, España')).toEqual({ city: 'Tudela', postal_code: '31500', street: 'C. Mayor, 1' });
    expect(townOf('Plaza Vieja, 2, Lesaka')).toEqual({ city: 'Lesaka', street: 'Plaza Vieja, 2' });
    // the town, not the province, when there is no postcode
    expect(townOf('Calle Mayor 5, Irún, Gipuzkoa')).toEqual({ city: 'Irún', street: 'Calle Mayor 5' });
    expect(townOf('Calle Mayor 5, 20300, Irún, Gipuzkoa')).toEqual({ city: 'Irún', postal_code: '20300', street: 'Calle Mayor 5' });
    expect(townOf('Rue X 3, Hendaye 64700, Francia')).toEqual({ city: 'Hendaye', postal_code: '64700', street: 'Rue X 3' });
    expect(townOf('Calle Mayor')).toBeNull();
  });

  it('sends the street without the town and lists a repeated time once', () => {
    const cfg = config();
    Object.assign(cfg.calendar.events.list[0], { times: ['19:00', '19:00'], date: ['2099-07-01', '1/7/2099'] });
    const [one, ...rest] = desiredListings(cfg);
    expect(rest).toEqual([]);
    expect(one.venue.address).toMatchObject({ address_1: 'C. Mayor, 1', city: 'Tudela', postal_code: '31500', country: 'ES' });
  });

  it('turns the editor markdown into the tags Eventbrite keeps', () => {
    expect(mdToHtml('Hola **mundo** y *tú*\nsegunda línea\n\n- uno\n- dos\n\n## Título\n[web](https://a.b/x_y_z?q=1&r=2) <script>')).toBe(
      '<p>Hola <strong>mundo</strong> y <em>tú</em><br>segunda línea</p><ul><li>uno</li><li>dos</li></ul><h2>Título</h2>' +
        '<p><a href="https://a.b/x_y_z?q=1&amp;r=2">web</a> &lt;script&gt;</p>',
    );
    expect(mdToHtml('[mi página](/misa/)', 'https://s.parroquia.app')).toContain('href="https://s.parroquia.app/misa/"');
    expect(mdToHtml('[mal](javascript:void)')).toBe('<p>mal</p>');
  });

  describe('description', () => {
    const withEvent = (extra = {}, type = {}) => {
      const cfg = config();
      Object.assign(cfg['event-types'].list[0], type);
      Object.assign(cfg.calendar.events.list[0], extra);
      return desiredListings(cfg, Date.now(), 's')[0];
    };
    const link = (w) => w.blocks.at(-1).html;

    it('uses the text, pictures and text/gallery sections of the event page, and links to the home', () => {
      const w = withEvent({
        notes: ['Una **charla**'],
        images: ['/media/a/logo.png', '/media/a/dos.png'],
        sections: [
          { type: 'text', title: 'Dónde', html: 'En la iglesia' },
          { type: 'gallery', images: ['/media/a/dos.png', '/media/a/tres.png'] },
          { type: 'text', html: 'oculto', tags: ['hidden'] },
          { type: 'accordion', elements: [{ title: 'q', html: 'a' }] },
        ],
      }, { defaults: { eventbrite: true, location: ['c'], times: ['19:00'], sections: [{ type: 'text', html: 'Del grupo' }] } });
      expect(w.blocks.map((b) => b.kind)).toEqual(['text', 'image', 'text', 'text', 'image', 'text']);
      expect(w.blocks[0].html).toBe('<p>Una <strong>charla</strong></p>');
      expect(w.blocks[1].url).toBe('https://data.parroquia.app/s/a-dos.png'); // the first picture is the listing's own
      expect(w.blocks[2].html).toBe('<p>Del grupo</p>'); // the group's default sections come first
      expect(w.blocks[3].html).toBe('<h2>Dónde</h2><p>En la iglesia</p>');
      expect(w.blocks[4].url).toBe('https://data.parroquia.app/s/a-tres.png'); // not repeated
      expect(link(w)).toContain('href="https://s.parroquia.app/"');
      expect(w.event.summary).toBe('Una charla');
    });

    it('falls back to the group page content when the event has none', () => {
      const w = withEvent({}, { sections: [{ type: 'text', html: 'Sobre el grupo' }] });
      expect(w.blocks.map((b) => b.html).slice(0, 1)).toEqual(['<p>Sobre el grupo</p>']);
      expect(w.event.summary).toBe('Sobre el grupo');
    });

    it('links to the event page when it has one, unless the slug is taken', () => {
      expect(link(withEvent({ createPage: true }))).toContain('href="https://s.parroquia.app/charla/"');
      expect(link(withEvent({ createPage: false }, { createPage: true }))).toContain('href="https://s.parroquia.app/"');
      expect(link(withEvent({}, { defaults: { createPage: true, eventbrite: true, location: ['c'], times: ['19:00'] } }))).toContain('/charla/');
      const cfg = config();
      cfg.calendar.events.list[0].createPage = true;
      cfg.pages = { list: [{ title: 'Charla' }] };
      expect(desiredListings(cfg, Date.now(), 's')[0].blocks.at(-1).html).toContain('href="https://s.parroquia.app/"');
      cfg.dev = { siteurl: 'parroquia.example/' };
      expect(desiredListings(cfg, Date.now(), 's')[0].blocks.at(-1).html).toContain('href="https://parroquia.example/"');
    });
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

    expect(await run()).toHaveLength(7); // organizer, venue, event, ticket, description (read + write), publish
    failPublish = false;
    expect(await run()).toEqual(['/events/N/publish/']);
    expect(await run()).toEqual([]);
    cfg.calendar.events.list[0].date = ['2099-07-02'];
    expect(await run()).toEqual(['/events/N/']);
    cfg.calendar.events.list[0].eventbrite = false;
    expect(await run()).toEqual(['/events/N/unpublish/']);
  });

  it('names the organizer after the site, uploads its icon and sends GETs without a JSON content type', async () => {
    const cfg = { ...config(), info: { ...config().info, title: 'Parroquia de Bidasoa' }, theme: { icon: 'https://img.test/icon.png' } };
    const calls = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (url, init = {}) => {
      const method = init.method || 'GET';
      calls.push({ url, method, headers: init.headers || {}, body: init.body });
      if (url === 'https://img.test/icon.png') return new Response(new Uint8Array([0x89, 0x50, 1, 2]));
      if (url.startsWith('https://s3.test/')) return new Response(null, { status: 204 });
      if (url.includes('/media/upload/?type=')) return Response.json({ upload_url: 'https://s3.test/up', upload_data: { k: 'v' }, file_parameter_name: 'file', upload_token: 'tok' });
      return Response.json({ id: String(calls.length) });
    });
    const env = { EVENTBRITE_TOKEN: 't', EVENTBRITE_ORG_ID: '1', REGDB: makeD1(), CONTENT: { get: async () => ({ text: async () => JSON.stringify(cfg) }) } };
    await syncEventbrite(env, 's');

    expect(errors).not.toHaveBeenCalled();
    const eb = calls.filter((c) => c.url.includes('eventbriteapi.com'));
    for (const c of eb.filter((x) => x.method === 'GET')) expect(c.headers['Content-Type']).toBeUndefined();
    expect(eb.some((c) => c.url.endsWith('/media/upload/?type=image-organizer-logo'))).toBe(true);
    const org = eb.find((c) => c.url.endsWith('/organizations/1/organizers/'));
    expect(JSON.parse(org.body).organizer).toMatchObject({ name: 'Parroquia de Bidasoa', logo_id: expect.any(String) });
    const before = eb.length;
    await syncEventbrite(env, 's'); // nothing changed: the organizer is not touched again
    expect(calls.filter((c) => c.url.includes('eventbriteapi.com')).length).toBe(before);
  });
});
