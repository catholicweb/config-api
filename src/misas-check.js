/**
 * Reads the misas-check.json that each site publishes at build time (web-template's
 * misasCheck.js): misas.org times next to the site's own for one ordinary week. Here they
 * are only compared, for the "things to fix" section of the stats email.
 */
const MAX_AGE_DAYS = 45;
const DAY = 86400000;

/** Days where the two lists of times differ, per place. */
export function diffCheck(check) {
  const differ = (times) => check.week
    .map((date) => ({ date, web: times.web?.[date] || [], misas: times.misas?.[date] || [] }))
    .filter((d) => d.web.join() !== d.misas.join());
  // One entry per place for its Masses, and another for its adoration.
  const places = (check.places || []).flatMap((p) => {
    const base = { name: p.name, address: p.address, misasUri: p.misasUri, page: p.page };
    const masses = { ...base, diffs: differ(p) };
    return p.adoration ? [masses, { ...base, kind: 'adoration', notes: p.adoration.notes, diffs: differ(p.adoration) }] : [masses];
  });
  return { from: check.week[0], to: check.week[check.week.length - 1], places, unmatched: check.unmatched || [] };
}

async function siteUrl(env, slug) {
  const obj = await env.CONTENT.get(`${slug}/config.json`);
  const custom = obj ? JSON.parse(await obj.text())?.dev?.siteurl : '';
  return custom ? `https://${String(custom).replace(/^https?:\/\//i, '').replace(/\/+$/, '')}` : `https://${slug}.parroquia.app`;
}

/** The differences of a site, or null when it publishes no recent, successful check. */
export async function loadCheck(env, slug, now = new Date()) {
  const url = await siteUrl(env, slug);
  const res = await fetch(`${url}/misas-check.json`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  const check = await res.json().catch(() => null);
  if (!check?.ok || !Array.isArray(check.week) || !(now.getTime() - Date.parse(check.checkedAt) <= MAX_AGE_DAYS * DAY)) return null;
  return { ...diffCheck(check), siteUrl: url };
}
