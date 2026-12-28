import { describe, it, expect } from 'vitest';
import { resolveMapsLink } from '../../src/google-places.js';

const redirect = (location) => async () => new Response(null, { status: 302, headers: { location } });

describe('resolveMapsLink', () => {
  it('follows a share link to Google Maps, through the consent page', async () => {
    const full = 'https://www.google.com/maps/place/x';
    expect(await resolveMapsLink('https://maps.app.goo.gl/abc', redirect(full))).toBe(full);
    expect(await resolveMapsLink('https://maps.app.goo.gl/abc', redirect(`https://consent.google.com/ml?continue=${encodeURIComponent(full)}`))).toBe(full);
  });

  it('never requests other hosts, nor returns them', async () => {
    let calls = 0;
    expect(await resolveMapsLink('https://example.com/a', async () => { calls++; })).toBeNull();
    expect(calls).toBe(0);
    expect(await resolveMapsLink('https://maps.app.goo.gl/abc', redirect('https://example.com/'))).toBeNull();
  });
});
