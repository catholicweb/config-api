/**
 * Event registrations (sign-ups) for web-template event / event-type pages.
 *
 * Storage: Cloudflare D1 (binding `REGDB`, database `parroquia-registrations`).
 * It is NOT the public `parroquia` R2 bucket: everything in that bucket is
 * served from data.parroquia.app. One row per registration:
 *   - plaintext columns: id, site, event_key, event_label, people, timestamps
 *     (non-personal, needed for listing/capacity/retention),
 *     email_hmac (HMAC of the email, only used for rate limiting) and
 *     secret_hash (SHA-256 of the edit secret);
 *   - `data` + `iv`: the personal data (name, phone, email, notes, lang) as an
 *     AES-GCM-256 blob. The key is derived per site from the REG_KEY secret
 *     (HKDF), and the ciphertext is bound to its row via AAD = `site|id`, so a
 *     blob copied to another row or site fails to decrypt.
 *
 * Routes (open, like /api/fcm/token; gated by Cloudflare Turnstile on create):
 *   POST   /api/register         create (body below) -> emails the confirmation
 *   GET    /api/register/:id?k=  load one registration for the edit form
 *   PUT    /api/register/:id     update (body: { k, ...fields })
 *   DELETE /api/register/:id?k=  cancel
 * Editor-gated (routed in worker.js):
 *   GET    /sites/:slug/registrations[?event=<key>][&format=csv]
 *
 * Turnstile follows the canonical siteverify contract: success === true, the
 * expected action, and an approved frontend hostname (see allowedHostnames).
 */
import {
  validateSlug,
  validateEmail,
  normalizeEmail,
  readJsonBody,
  sha256Hex,
  generateToken,
  timingSafeEqual,
  bytesToBase64,
  base64ToBytes,
  toHex,
} from './index.js';
import { notifySubscribers } from './registration-notify.js';
import { DEFAULT_BRAND, siteBranding, brandedFrom } from './branding.js';
import { registrationRules, closedReason, chosenOptions, hasUnknownOption, missingRequired, capacityWhere, parseOption } from './registration-limits.js';
import { ensureSchema, backfillChoices, availability, getAvailability } from './registration-capacity.js';

export const REG_ACTION = 'register';
export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export const LIMITS = {
  name: 120,
  phone: 40,
  email: 254,
  notes: 2000,
  label: 200,
  eventKey: 120,
  people: 500,
  extra: 20,
  extraValue: 1000,
  token: 2048,
};
// Max registrations created per email address per hour (mail-bombing guard).
export const RATE_PER_EMAIL_HOUR = 5;
const DEFAULT_RETENTION_DAYS = 365;

const enc = new TextEncoder();
const dec = new TextDecoder();
const json = (obj, status = 200) =>
  Response.json(obj, { status, headers: { 'Cache-Control': 'no-store' } });

// ---------------------------------------------------------------------------
// Crypto
// ---------------------------------------------------------------------------

// REG_KEY is base64 of 32 random bytes (like AUTH_KEY). Any other string is
// accepted too and hashed to 32 bytes, so a differently-formatted secret does
// not take registrations down.
async function rootKeyBytes(env) {
  if (!env.REG_KEY) return null;
  try {
    const raw = base64ToBytes(env.REG_KEY);
    if (raw.length === 32) return raw;
  } catch {
    /* not base64: fall through */
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(env.REG_KEY))));
}

// Per-site subkeys (AES-GCM for the blob, HMAC for the rate-limit digest).
export async function siteKeys(env, slug) {
  const raw = await rootKeyBytes(env);
  if (!raw) return null;
  const root = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const derive = (info, algorithm, usages) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(`${info}:${slug}`) },
      root,
      algorithm,
      false,
      usages,
    );
  return {
    enc: await derive('parroquia-reg-enc', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    mac: await derive('parroquia-reg-mac', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
    // Signs the editor-issued edit links (see adminEditToken).
    adm: await derive('parroquia-reg-admin', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
}

export async function seal(keys, slug, id, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(`${slug}|${id}`) },
    keys.enc,
    enc.encode(JSON.stringify(obj)),
  );
  return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(ct)) };
}

export async function open(keys, slug, id, row) {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(row.iv), additionalData: enc.encode(`${slug}|${id}`) },
      keys.enc,
      base64ToBytes(row.data),
    );
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}

export async function emailDigest(keys, email) {
  const sig = await crypto.subtle.sign('HMAC', keys.mac, enc.encode(normalizeEmail(email)));
  return toHex(new Uint8Array(sig));
}

// Edit links issued to an editor (the "edit" icon in the editor's registrations tab).
// The emailed secret is only stored as a hash, so it cannot be re-created. Instead of
// rotating it (which would break the link in the visitor's inbox) the editor gets a
// stateless token: HMAC(site key, id + UTC day), 64 hex chars like the emailed secret, so the
// public form needs no change. It is accepted on the day it was issued and the next one
// (24 to 48 h) and is only ever handed out to an authenticated editor of the site.
const DAY_MS = 86_400_000;
export async function adminEditToken(keys, id, now = Date.now()) {
  const day = Math.floor(now / DAY_MS);
  const sig = await crypto.subtle.sign('HMAC', keys.adm, enc.encode(`edit|${id}|${day}`));
  return toHex(new Uint8Array(sig));
}

async function validAdminToken(keys, id, token, now = Date.now()) {
  for (const t of [now, now - DAY_MS]) {
    if (timingSafeEqual(await adminEditToken(keys, id, t), token)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Turnstile
// ---------------------------------------------------------------------------

// The site's parsed config.json, or null when missing/unreadable.
export async function loadSiteConfig(env, slug) {
  try {
    const obj = await env.CONTENT.get(`${slug}/config.json`);
    return obj ? JSON.parse(await obj.text()) : null;
  } catch {
    return null;
  }
}

// Frontend hostnames allowed to have produced a Turnstile token (and to be
// linked from the confirmation email) for this site: its parroquia.app
// subdomain, the host of its own `dev.siteurl` (custom domain), plus any
// comma-separated TURNSTILE_HOSTNAMES. Only put localhost/127.0.0.1 in
// TURNSTILE_HOSTNAMES for local dev (.dev.vars), never in production.
export async function allowedHostnames(env, slug, loadedConfig) {
  const hosts = new Set([`${slug}.parroquia.app`]);
  try {
    // `loadedConfig` lets the caller share one config.json read (undefined = read it here).
    const cfg = loadedConfig !== undefined ? loadedConfig : await loadSiteConfig(env, slug);
    const siteurl = cfg?.dev?.siteurl;
    if (typeof siteurl === 'string' && siteurl) {
      const u = new URL(/^https?:\/\//i.test(siteurl) ? siteurl : `https://${siteurl}`);
      if (u.hostname) hosts.add(u.hostname.toLowerCase());
    }
  } catch {
    /* unreadable config: keep the default subdomain only */
  }
  for (const h of String(env.TURNSTILE_HOSTNAMES || '').split(',')) {
    const t = h.trim().toLowerCase();
    if (t) hosts.add(t);
  }
  return hosts;
}

// Canonical siteverify. Fails closed on every error path.
export async function verifyTurnstile(env, token, ip, hostnames) {
  if (!env.TURNSTILE_SECRET) return { ok: false, status: 503, error: 'captcha not configured' };
  if (typeof token !== 'string' || !token || token.length > LIMITS.token || hostnames.size === 0) {
    return { ok: false, status: 403, error: 'captcha failed' };
  }
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set('remoteip', ip);
  let result;
  try {
    const r = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: form,
    });
    if (!r.ok) throw new Error(`siteverify ${r.status}`);
    result = await r.json();
  } catch (e) {
    console.error('turnstile: siteverify failed:', e?.message);
    return { ok: false, status: 403, error: 'captcha failed' };
  }
  if (!result.success || result.action !== REG_ACTION || !hostnames.has(String(result.hostname).toLowerCase())) {
    return { ok: false, status: 403, error: 'captcha failed' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// Answers to the event's optional extra questions: [{ id, label, value }] (value: string or boolean).
// Stored inside the encrypted blob, so no DB migration. undefined when the client sent none.
export function cleanExtra(v) {
  if (!Array.isArray(v)) return undefined;
  return v
    .slice(0, LIMITS.extra)
    .map((e) => ({
      id: str(e?.id, 64),
      label: str(e?.label, LIMITS.label),
      value: typeof e?.value === 'boolean' ? e.value : str(e?.value, LIMITS.extraValue),
    }))
    .filter((e) => e.id && e.label && e.value !== '');
}

// Returns { ok, fields } or { ok:false, error }.
export function validateFields(d) {
  const name = str(d.name, LIMITS.name);
  const phone = str(d.phone, LIMITS.phone);
  const email = str(d.email, LIMITS.email);
  const notes = str(d.notes, LIMITS.notes);
  const people = Number(d.people);
  const extra = cleanExtra(d.extra);
  if (!name) return { ok: false, error: 'name is required' };
  if (!phone || !/^[+()\d\s.\-]{5,}$/.test(phone)) return { ok: false, error: 'a valid phone is required' };
  if (!validateEmail(email)) return { ok: false, error: 'a valid email is required' };
  if (!Number.isInteger(people) || people < 1 || people > LIMITS.people) {
    return { ok: false, error: `people must be a whole number between 1 and ${LIMITS.people}` };
  }
  return { ok: true, fields: { name, phone, email: normalizeEmail(email), people, notes, ...(extra ? { extra } : {}) } };
}

export const validEventKey = (k) => typeof k === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(k);

export async function siteExists(env, slug) {
  return !!(await env.CONTENT.head(`${slug}/config.json`));
}

// ---------------------------------------------------------------------------
// Email (Resend, same provider and sender as the magic links)
// ---------------------------------------------------------------------------

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STRINGS = {
  es: {
    subject: (ev) => `Tu inscripción: ${ev}`,
    hello: (n) => `Hola ${n},`,
    intro: 'Hemos recibido tu inscripción. Estos son los datos:',
    event: 'Evento', name: 'Responsable', phone: 'Teléfono', email: 'Email',
    people: 'Personas', notes: 'Observaciones',
    edit: 'Si necesitas cambiar o cancelar tu inscripción, usa este enlace (personal, no lo compartas):',
    button: 'Modificar mi inscripción',
    ignore: 'Si no has hecho esta inscripción, puedes ignorar este correo.',
    waitSubject: (ev) => `Lista de espera: ${ev}`,
    waitIntro: 'Ahora mismo no quedan plazas, así que te hemos apuntado en la lista de espera. TU PLAZA NO ESTÁ RESERVADA: si queda una libre, los organizadores se pondrán en contacto contigo. Estos son los datos:',
  },
  en: {
    subject: (ev) => `Your registration: ${ev}`,
    hello: (n) => `Hello ${n},`,
    intro: 'We have received your registration. Here are the details:',
    event: 'Event', name: 'Person in charge', phone: 'Phone', email: 'Email',
    people: 'People', notes: 'Notes',
    edit: 'If you need to change or cancel your registration, use this link (personal, please do not share it):',
    button: 'Edit my registration',
    ignore: 'If you did not make this registration, you can ignore this email.',
    waitSubject: (ev) => `Waiting list: ${ev}`,
    waitIntro: 'There are no places left right now, so we have put you on the waiting list. YOUR PLACE IS NOT RESERVED: if one becomes free, the organizers will get in touch. Here are the details:',
  },
};

// Logo (or an initial on the accent colour when the site has no usable icon) + site name.
function brandHeader(brand) {
  const initial = esc(Array.from(brand.name)[0]?.toUpperCase() || 'P');
  const logo = brand.iconUrl
    ? `<img src="${esc(brand.iconUrl)}" width="40" height="40" alt="" style="display:block;width:40px;height:40px;border-radius:8px;object-fit:cover;">`
    : `<div style="width:40px;height:40px;line-height:40px;border-radius:8px;background:${esc(brand.color)};color:#fff;text-align:center;font-size:20px;font-weight:bold;">${initial}</div>`;
  return `<table cellpadding="0" cellspacing="0" style="margin:0 0 24px;"><tr><td style="padding-right:12px;vertical-align:middle;">${logo}</td><td style="vertical-align:middle;font-size:18px;font-weight:bold;color:#1a1a1a;">${esc(brand.name)}</td></tr></table>`;
}

export function buildEmail(lang, { eventLabel, fields, link, brand = DEFAULT_BRAND, waitlist = false }) {
  const answer = (v, en) => (v === true ? (en ? 'Yes' : 'Sí') : v === false ? 'No' : String(v));
  const t = STRINGS[String(lang || '').toLowerCase().startsWith('en') ? 'en' : 'es'];
  const rows = [
    [t.event, eventLabel], [t.name, fields.name], [t.phone, fields.phone],
    [t.email, fields.email], [t.people, String(fields.people)], [t.notes, fields.notes || '—'],
    ...(fields.extra || []).map((e) => [e.label, answer(e.value, t === STRINGS.en)]),
  ];
  const intro = waitlist ? t.waitIntro : t.intro;
  const text = `${t.hello(fields.name)}\n\n${intro}\n\n`
    + rows.map(([k, v]) => `${k}: ${v}`).join('\n')
    + `\n\n${t.edit}\n${link}\n\n${t.ignore}\n\n— ${brand.name}`;
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border-top:4px solid ${esc(brand.color)};margin:24px 16px;padding:32px 24px;"><tr><td>
${brandHeader(brand)}
<p style="margin:0 0 12px;color:#1a1a1a;font-size:16px;">${esc(t.hello(fields.name))}</p>
<p style="margin:0 0 16px;color:#444;font-size:16px;">${esc(intro)}</p>
<table cellpadding="6" cellspacing="0" style="margin:0 0 20px;font-size:15px;color:#333;">${rows
    .map(([k, v]) => `<tr><td style="color:#888;vertical-align:top;">${esc(k)}</td><td style="white-space:pre-wrap;">${esc(v)}</td></tr>`)
    .join('')}</table>
<p style="margin:0 0 12px;color:#444;font-size:15px;">${esc(t.edit)}</p>
<p style="margin:0 0 20px;"><a href="${esc(link)}" style="display:inline-block;padding:12px 24px;background:${esc(brand.color)};color:#fff;text-decoration:none;border-radius:6px;font-weight:bold;">${esc(t.button)}</a></p>
<p style="margin:0;color:#888;font-size:13px;">${esc(t.ignore)}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: (waitlist ? t.waitSubject : t.subject)(eventLabel), text, html };
}

// `brand` (from siteBranding) sets the sender name; without it the default Parroquia App sender is used.
// A transient failure (network error, 429, 5xx) is retried once; the same Idempotency-Key makes
// sure a retry after a lost response cannot deliver two emails. Never throws.
export async function sendRegistrationEmail(env, to, mail, brand) {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY not configured' };
  const body = JSON.stringify({
    from: brand ? brandedFrom(env, brand) : env.FROM_EMAIL || 'Parroquia App <no-reply@parroquia.app>',
    to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  const headers = {
    Authorization: `Bearer ${env.RESEND_API_KEY}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': crypto.randomUUID(),
  };
  let error = 'unknown';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers, body });
      if (res.ok) return { ok: true };
      error = `Resend ${res.status}`;
      if (res.status !== 429 && res.status < 500) break; // permanent (bad domain, bad address...)
    } catch (e) {
      error = e.message;
    }
  }
  return { ok: false, error };
}

// The page the visitor registered from (origin + path), but only when its host is one of the
// site's own hostnames: a caller-supplied URL must never make an email (or an editor's link)
// point at a third-party site. '' when missing or not acceptable.
function ownPageUrl(pageUrl, hostnames) {
  try {
    const u = new URL(String(pageUrl));
    if (u.protocol === 'https:' && hostnames.has(u.hostname.toLowerCase())) {
      const page = `${u.origin}${u.pathname}`;
      return page.length <= 500 ? page : '';
    }
  } catch {
    /* not a URL */
  }
  return '';
}

// Root of the site: its custom domain (config.json dev.siteurl) when it has one, else <slug>.parroquia.app.
function siteRoot(slug, cfg) {
  try {
    const siteurl = cfg?.dev?.siteurl;
    if (typeof siteurl === 'string' && siteurl) {
      const u = new URL(/^https?:\/\//i.test(siteurl) ? siteurl : `https://${siteurl}`);
      if (u.hostname) return `https://${u.hostname.toLowerCase()}/`;
    }
  } catch {
    /* unreadable config: keep the default subdomain */
  }
  return `https://${slug}.parroquia.app/`;
}

// Edit link base: the page the visitor registered from, else `fallback`, else the site root.
function editLink(pageUrl, slug, hostnames, id, secret, fallback) {
  const base = ownPageUrl(pageUrl, hostnames) || fallback || `https://${slug}.parroquia.app/`;
  return `${base}?edit=${encodeURIComponent(`${id}.${secret}`)}`;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function db(env) {
  return env.REGDB || null;
}

// Tell the organizers who subscribed (see registration-notify.js). Never delays or
// fails the visitor's request: runs after the response when the runtime allows it.
function later(ctx, promise) {
  const safe = promise.catch((e) => console.error('registration: notification failed:', e?.message));
  if (ctx?.waitUntil) ctx.waitUntil(safe);
  return safe;
}

// Answers to limited questions are stored by their clean label (a stray ";45" is dropped).
function normalizeExtra(extra, rules) {
  if (!extra || !rules) return extra;
  return extra.map((e) => (rules.limited.has(e.id) && typeof e.value === 'string' ? { ...e, value: parseOption(e.value).label } : e));
}

// Answers whose value differs from the previous ones (an old answer to an option that has since
// been removed from the event must not block an unrelated edit).
const changedAnswers = (extra, prevExtra) =>
  (extra || []).filter((e) => (prevExtra || []).find((p) => p.id === e.id)?.value !== e.value);

async function createRegistration(env, request, ctx) {
  const body = await readJsonBody(request);
  if (!body.ok) return json({ error: body.error }, 400);
  const d = body.data && typeof body.data === 'object' ? body.data : {};

  const slug = d.site;
  if (!validateSlug(slug)) return json({ error: 'invalid site' }, 400);
  if (!validEventKey(d.event)) return json({ error: 'invalid event' }, 400);
  const checked = validateFields(d);
  if (!checked.ok) return json({ error: checked.error }, 400);
  if (d.consent !== true) return json({ error: 'consent is required' }, 400);
  // Honeypot: real visitors never fill it in. Rejected visibly, never with a fake success: a password
  // manager or autofill can fill a hidden field, and that person must not be told they are registered.
  if (typeof d.website === 'string' && d.website) return json({ error: 'rejected' }, 400);

  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);

  if (!(await siteExists(env, slug))) return json({ error: 'unknown site' }, 404);

  const cfg = await loadSiteConfig(env, slug); // one read: hostnames + branding
  const hostnames = await allowedHostnames(env, slug, cfg);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const captcha = await verifyTurnstile(env, d.turnstile, ip, hostnames);
  if (!captcha.ok) return json({ error: captcha.error }, captcha.status);

  const fields = checked.fields;
  // Limits and closing date of the event (config.json, never the request): see registration-limits.js.
  const rules = registrationRules(cfg, d.event);
  const closed = closedReason(rules);
  if (closed && !waitlist) return json({ error: 'registration closed', code: closed }, 409);
  const missing = missingRequired(fields.extra, rules);
  if (missing) return json({ error: `an answer is required: ${missing}`, code: 'required' }, 400);
  const closed = closedReason(rules);
  if (closed && !waitlist) return json({ error: 'registration closed', code: closed }, 409);
  const missing = missingRequired(fields.extra, rules);
  if (missing) return json({ error: `an answer is required: ${missing}`, code: 'required' }, 400);
  // A full event or option offers "let me know if a space frees up": a normal registration with a
  // flag. It takes no place (never counted, never checked against a limit) until the person (when
  // there is room) or an editor unflags it. A closed event (max 0, past the end date) works the
  // same way: it only accepts the waiting list.
  const waitlist = d.waitlist === true;
  if (hasUnknownOption(fields.extra, rules)) return json({ error: 'invalid option' }, 400);
  if (fields.extra) fields.extra = normalizeExtra(fields.extra, rules);
  const chosen = chosenOptions(fields.extra, rules);
  const needsChoices = !!rules?.groups.length;
  await ensureSchema(env);
  if (needsChoices) await backfillChoices(env, keys, slug, d.event, rules);
  const now = Date.now();
  const mac = await emailDigest(keys, fields.email);
  const recent = await db(env)
    .prepare('SELECT COUNT(*) AS n FROM registrations WHERE email_hmac = ? AND created_at > ?')
    .bind(mac, now - 3_600_000)
    .first();
  if ((recent?.n ?? 0) >= RATE_PER_EMAIL_HOUR) return json({ error: 'too many registrations, try later' }, 429);

  const id = generateToken().slice(0, 32);
  const secret = generateToken();
  const eventLabel = str(d.eventLabel, LIMITS.label) || d.event;
  const lang = str(d.lang, 12);
  // pageUrl (the event / type page) lets an editor's edit link open on that same page.
  const sealed = await seal(keys, slug, id, { ...fields, lang, pageUrl: ownPageUrl(d.pageUrl, hostnames) });
  // Never store something we could not read back (wrong/rotated key, crypto fault).
  const check = await open(keys, slug, id, sealed).catch(() => null);
  if (!check || check.email !== fields.email) {
    console.error('registration: sealed data does not round-trip, nothing stored');
    return json({ error: 'could not save registration' }, 500);
  }
  // The visitor is only told "registered" after the row is confirmed: exactly one row written AND read back.
  let saved = false;
  let full = false;
  try {
    // The limits are checked inside the INSERT itself (one statement), so two people racing for the
    // last place cannot both get it: zero rows written means "full".
    const cap = waitlist ? { where: '', binds: [] } : capacityWhere({ site: slug, eventKey: d.event, people: fields.people, rules, chosen });
    const cols = 'id, site, event_key, event_label, people, email_hmac, secret_hash, iv, data, created_at, updated_at, choices, waitlist';
    const vals = [id, slug, d.event, eventLabel, fields.people, mac, await sha256Hex(secret), sealed.iv, sealed.data, now, now, needsChoices ? JSON.stringify(chosen) : null, waitlist ? 1 : 0];
    const marks = vals.map(() => '?').join(',');
    const r = await db(env)
      .prepare(cap.where ? `INSERT INTO registrations (${cols}) SELECT ${marks} WHERE ${cap.where}` : `INSERT INTO registrations (${cols}) VALUES (${marks})`)
      .bind(...vals, ...cap.binds)
      .run();
    saved = r?.success !== false && Number(r?.meta?.changes) === 1;
    full = !!cap.where && Number(r?.meta?.changes) === 0;
    if (saved) saved = !!(await db(env).prepare('SELECT id FROM registrations WHERE id = ?').bind(id).first());
  } catch (e) {
    console.error('registration: insert failed:', e?.message);
  }
  if (full) return json({ error: 'full', code: 'full', availability: await availability(env, keys, slug, d.event, rules) }, 409);
  if (!saved) return json({ error: 'could not save registration' }, 500);

  const link = editLink(d.pageUrl, slug, hostnames, id, secret);
  // The visitor's confirmation wears the site's own branding (read from its config.json, never
  // from the request); emails to editors keep the Parroquia App branding.
  const brand = siteBranding(cfg, slug);
  const sent = await sendRegistrationEmail(env, fields.email, buildEmail(lang, { eventLabel, fields, link, brand, waitlist }), brand);
  if (!sent.ok) console.error('registration: confirmation email failed:', sent.error);
  later(ctx, notifySubscribers(env, slug, waitlist ? 'waitlist' : 'new', { eventKey: d.event, eventLabel, fields }));
  return json({ ok: true, id, emailSent: sent.ok }, 201);
}

// Loads a row and checks the edit secret: the one emailed to the visitor, or a token issued
// to an editor of the site (adminEditToken). Returns { row, viaEditor } or { res }.
async function loadWithSecret(env, id, secret) {
  if (!db(env)) return { res: json({ error: 'registrations not configured' }, 503) };
  if (!/^[0-9a-f]{32}$/.test(id) || typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) {
    return { res: json({ error: 'not found' }, 404) };
  }
  const row = await db(env).prepare('SELECT * FROM registrations WHERE id = ?').bind(id).first();
  if (!row) return { res: json({ error: 'not found' }, 404) };
  if (timingSafeEqual(row.secret_hash, await sha256Hex(secret))) return { row, viaEditor: false };
  const keys = await siteKeys(env, row.site);
  if (keys && (await validAdminToken(keys, id, secret))) return { row, viaEditor: true };
  return { res: json({ error: 'not found' }, 404) };
}

async function getRegistration(env, id, url) {
  const { row, res, viaEditor } = await loadWithSecret(env, id, url.searchParams.get('k'));
  if (res) return res;
  const keys = await siteKeys(env, row.site);
  const data = keys && (await open(keys, row.site, id, row));
  if (!data) return json({ error: 'registration unavailable' }, 503);
  return json({
    ok: true,
    site: row.site,
    event: row.event_key,
    eventLabel: row.event_label,
    name: data.name, phone: data.phone, email: data.email, people: data.people, notes: data.notes, extra: data.extra || [],
    waitlist: !!row.waitlist,
    // Opened with an editor's link: the form may offer to take the person off the waiting list.
    editor: viaEditor,
  });
}

async function updateRegistration(env, id, request, ctx) {
  const body = await readJsonBody(request);
  if (!body.ok) return json({ error: body.error }, 400);
  const { row, res, viaEditor } = await loadWithSecret(env, id, body.data?.k);
  if (res) return res;
  const checked = validateFields(body.data);
  if (!checked.ok) return json({ error: checked.error }, 400);
  const keys = await siteKeys(env, row.site);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  const prev = await open(keys, row.site, id, row);
  const f = checked.fields;
  const rules = registrationRules(await loadSiteConfig(env, row.site), row.event_key);
  if (!viaEditor && hasUnknownOption(changedAnswers(f.extra, prev?.extra), rules)) return json({ error: 'invalid option' }, 400);
  const extra = normalizeExtra(f.extra ?? prev?.extra ?? [], rules);
  const missing = viaEditor ? null : missingRequired(extra, rules); // editors may fix old registrations as they are
  if (missing) return json({ error: `an answer is required: ${missing}`, code: 'required' }, 400);
  const sealed = await seal(keys, row.site, id, { ...f, extra, lang: prev?.lang || '', pageUrl: prev?.pageUrl || '' });
  const check = await open(keys, row.site, id, sealed).catch(() => null);
  if (!check || check.email !== f.email) return json({ error: 'could not save registration' }, 500);

  const needsChoices = !!rules?.groups.length;
  const chosen = chosenOptions(extra, rules);
  let cap = { where: '', binds: [] };
  await ensureSchema(env);
  if (needsChoices) await backfillChoices(env, keys, row.site, row.event_key, rules);
  // Editors fixing a registration on a visitor's behalf can go over a limit (they know best);
  // a visitor's edit is checked, but only when it takes more places than before. Someone on the
  // waiting list holds no place, so a plain edit has nothing to check; but when they ask to take
  // their place (`waitlist: false`, from the link of their email, once the organizers tell them there
  // is room) it is checked like a new registration, in the same statement.
  const takePlace = !viaEditor && !!row.waitlist && body.data?.waitlist === false;
  if (rules && !viaEditor && (!row.waitlist || takePlace)) {
    const prevChosen = row.choices ? JSON.parse(row.choices) : chosenOptions(prev?.extra, rules);
    cap = capacityWhere({ site: row.site, eventKey: row.event_key, selfId: id, people: f.people, rules, chosen, prev: takePlace ? null : { people: row.people, chosen: prevChosen } });
  }
  const waitlist = viaEditor && typeof body.data?.waitlist === 'boolean' ? (body.data.waitlist ? 1 : 0) : takePlace ? 0 : row.waitlist ? 1 : 0;
  const set = 'people = ?, email_hmac = ?, iv = ?, data = ?, updated_at = ?, waitlist = ?' + (needsChoices ? ', choices = ?' : '');
  const vals = [f.people, await emailDigest(keys, f.email), sealed.iv, sealed.data, Date.now(), waitlist];
  if (needsChoices) vals.push(JSON.stringify(chosen));
  const r = await db(env)
    .prepare(`UPDATE registrations SET ${set} WHERE id = ?${cap.where ? ` AND ${cap.where}` : ''}`)
    .bind(...vals, id, ...cap.binds)
    .run();
  // Saved only if a row really changed (it may have been purged or cancelled meanwhile).
  if (r?.success === false || Number(r?.meta?.changes) !== 1) {
    const exists = cap.where && (await db(env).prepare('SELECT 1 AS x FROM registrations WHERE id = ?').bind(id).first());
    if (exists) return json({ error: 'full', code: 'full', availability: await availability(env, keys, row.site, row.event_key, rules) }, 409);
    return json({ error: 'not found' }, 404);
  }
  later(ctx, notifySubscribers(env, row.site, 'updated', { eventKey: row.event_key, eventLabel: row.event_label, fields: f }));
  return json({ ok: true });
}

async function deleteRegistration(env, id, url, ctx) {
  const { row, res } = await loadWithSecret(env, id, url.searchParams.get('k'));
  if (res) return res;
  // Read the data before it is gone, so the organizers can be told who cancelled.
  const keys = await siteKeys(env, row.site);
  const data = keys ? await open(keys, row.site, id, row) : null;
  const r = await db(env).prepare('DELETE FROM registrations WHERE id = ?').bind(row.id).run();
  if (r?.success === false || Number(r?.meta?.changes) !== 1) return json({ error: 'not found' }, 404);
  if (data) later(ctx, notifySubscribers(env, row.site, 'cancelled', { eventKey: row.event_key, eventLabel: row.event_label, fields: data }));
  return json({ ok: true });
}

/**
 * Dispatch for /api/register[/:id]. `segments` are the already-decoded path
 * segments. Returns a Response, or null when the route does not match.
 */
export async function handleRegister(env, request, segments, url, ctx) {
  if (segments[0] !== 'api' || segments[1] !== 'register' || segments.length > 3) return null;
  const method = request.method.toUpperCase();
  if (segments.length === 2) return method === 'POST' ? createRegistration(env, request, ctx) : null;
  // A fixed word, never a registration id (those are 32 hex characters).
  if (segments[2] === 'availability') return method === 'GET' ? getAvailability(env, url) : null;
  const id = segments[2];
  if (method === 'GET') return getRegistration(env, id, url);
  if (method === 'PUT') return updateRegistration(env, id, request, ctx);
  if (method === 'DELETE') return deleteRegistration(env, id, url, ctx);
  return null;
}

// ---------------------------------------------------------------------------
// Organizer access (caller must already be authorized for `slug`)
// ---------------------------------------------------------------------------

const csvCell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function listRegistrations(env, slug, url) {
  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  await ensureSchema(env);
  const event = url.searchParams.get('event');
  const stmt = event
    ? db(env).prepare('SELECT * FROM registrations WHERE site = ? AND event_key = ? ORDER BY created_at').bind(slug, event)
    : db(env).prepare('SELECT * FROM registrations WHERE site = ? ORDER BY created_at').bind(slug);
  const { results } = await stmt.all();
  const items = [];
  for (const row of results || []) {
    const data = (await open(keys, slug, row.id, row)) || {};
    items.push({
      id: row.id, event: row.event_key, eventLabel: row.event_label,
      createdAt: row.created_at, updatedAt: row.updated_at,
      name: data.name, phone: data.phone, email: data.email, people: row.people, notes: data.notes, extra: data.extra || [],
      waitlist: !!row.waitlist,
    });
  }
  if (url.searchParams.get('format') === 'csv') {
    const head = ['event', 'eventLabel', 'createdAt', 'name', 'phone', 'email', 'people', 'notes', 'extra'];
    const lines = [head.join(',')].concat(
      items.map((i) => head.map((h) => csvCell(h === 'createdAt' ? new Date(i.createdAt).toISOString() : h === 'extra' ? (i.extra || []).map((e) => `${e.label}: ${e.value}`).join(' | ') : i[h])).join(',')),
    );
    return new Response(lines.join('\n') + '\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  // `people` is the head count of confirmed places: people on the waiting list are not in it.
  return json({ ok: true, slug, total: items.length, waitlisted: items.filter((i) => i.waitlist).length, people: items.filter((i) => !i.waitlist).reduce((n, i) => n + i.people, 0), registrations: items });
}

// GET /sites/:slug/registrations/:id/edit-link (caller already authorized for `slug`).
// Returns the same kind of link the visitor gets by email, for an editor to fix a registration.
// It opens the public edit form, saves like a visitor's own edit and sends the visitor no email.
export async function registrationEditLink(env, slug, id) {
  if (!db(env)) return json({ error: 'registrations not configured' }, 503);
  const keys = await siteKeys(env, slug);
  if (!keys) return json({ error: 'registrations not configured' }, 503);
  if (!/^[0-9a-f]{32}$/.test(id)) return json({ error: 'not found' }, 404);
  const row = await db(env).prepare('SELECT * FROM registrations WHERE id = ? AND site = ?').bind(id, slug).first();
  if (!row) return json({ error: 'not found' }, 404);
  const cfg = await loadSiteConfig(env, slug);
  const hostnames = await allowedHostnames(env, slug, cfg);
  // Same page the visitor registered from (stored with the registration). Registrations made before
  // that was stored open on the site's root, which also shows the edit form.
  const page = (await open(keys, slug, id, row))?.pageUrl;
  return json({ ok: true, link: editLink(page, slug, hostnames, id, await adminEditToken(keys, id), siteRoot(slug, cfg)) });
}

// Retention: personal data is not kept forever. Called by the daily cron.
export async function purgeRegistrations(env) {
  if (!db(env)) return { deleted: 0 };
  const days = Number(env.REG_RETENTION_DAYS) > 0 ? Number(env.REG_RETENTION_DAYS) : DEFAULT_RETENTION_DAYS;
  const cutoff = Date.now() - days * 86_400_000;
  const r = await db(env).prepare('DELETE FROM registrations WHERE updated_at < ?').bind(cutoff).run();
  return { deleted: r?.meta?.changes ?? 0 };
}
