# Event registrations

Sign-ups for events, sent by the `web-template` event pages (`?register`). Code: `src/registration.js`,
routed from `src/worker.js`. (`README.md` stays the contract for everything else; the endpoint table
below is the contract for these routes.)

| Method | Path | Auth | Request | Response |
|--------|------|------|---------|----------|
| POST   | `/api/register` | Turnstile token in body | `{ site, event, eventLabel?, name, phone, email, people, notes?, consent: true, turnstile, lang?, pageUrl? }`: store an encrypted registration and email a confirmation with a personal edit link | `201 { ok, id, emailSent }` / `400/403/404/429/503` |
| GET    | `/api/register/:id?k=<secret>` | secret from the emailed link | load a registration for the edit form | `200 { ok, site, event, eventLabel, name, phone, email, people, notes }` / `404/503` |
| PUT    | `/api/register/:id` | secret in body | `{ k, name, phone, email, people, notes? }`: update | `200 { ok }` / `400/404/503` |
| DELETE | `/api/register/:id?k=<secret>` | secret from the emailed link | cancel | `200 { ok }` / `404/503` |
| GET    | `/sites/:slug/registrations` | `Bearer editor | admin` | optional `?event=<key>`, `?format=csv`: organizers read their decrypted sign-ups | `200 { ok, slug, total, people, registrations }` / `401/403/503` |
| GET    | `/sites/:slug/registrations/:id/edit-link` | `Bearer editor | admin` | edit link for one registration, to fix it on a visitor's behalf | `200 { ok, link }` / `401/403/404/503` |
| GET    | `/sites/:slug/registrations/subscription` | `Bearer editor` | is the calling editor subscribed to organizer notifications? | `200 { ok, subscribed }` / `400/401/403/503` |
| PUT    | `/sites/:slug/registrations/subscription` | `Bearer editor` | subscribe the calling editor | `200 { ok, subscribed: true }` |
| DELETE | `/sites/:slug/registrations/subscription` | `Bearer editor` | unsubscribe | `200 { ok, subscribed: false }` |

## Editors editing a registration

The editor tab "Inscripciones" has an edit icon per row. It calls `GET /sites/:slug/registrations/:id/edit-link`
and opens the returned link: the same `?edit=<id>.<k>` page and form the visitor gets by email, and it saves
through the same `PUT`/`DELETE /api/register/:id`. The link opens on the same page the visitor registered from (event or event-group page, on the site's custom domain when it has one): that page URL is stored in the encrypted blob at sign-up and only if its host is one of the site's own. Registrations made before this was stored open on the site root (custom domain if any), which also shows the edit form. The emailed secret is stored only as a hash, so it cannot be
re-created, and it is not rotated (the visitor's own link keeps working). Instead `k` is a stateless token,
`HMAC(site key, id + UTC day)` (HKDF info `parroquia-reg-admin`), accepted on the day it is issued and the
next (24 to 48 h). Only an authenticated editor/admin of the registration's site can get one. The visitor
receives no email: edits never email the visitor (only new registrations send a confirmation). Organizer
notification subscribers are still told about the change, as for any edit.

## Storage: Cloudflare D1

Binding `REGDB`, database `parroquia-registrations` (schema: `migrations/0001_registrations.sql`).
Deliberately **not** the public `parroquia` R2 bucket, which is served from `data.parroquia.app`.

Name, phone, email, notes and language are one AES-GCM-256 blob per row. The key is derived per site
from the `REG_KEY` secret (HKDF) and the blob is bound to its row with AAD `site|id`. Plaintext columns are
non-personal (`site`, `event_key`, `event_label`, `people`, timestamps) plus `email_hmac` (rate limiting only)
and `secret_hash` (SHA-256 of the edit secret). **Back up `REG_KEY`**: without it the data is unreadable.

## Organizer notifications

Any editor of a site can subscribe (editor tab "Inscripciones") to an email for every **new**, **modified**
or **cancelled** registration of that site. The email carries **no personal data**: only the event, the head
count of that registration, the running total of people for the event and a link to the editor, where the
data can be read. This keeps personal data (including allergies in the notes) out of inboxes, so it never
outlives the retention purge.
Code: `src/registration-notify.js`. Subscriptions live in the same D1 database (`registration_subscribers`,
created on first use, also in `migrations/0002_subscribers.sql`); the subscriber's email is stored
encrypted like the registrations. The admin secret has no email and cannot subscribe. Access is re-checked
at send time: a subscriber who is no longer an editor of the site is dropped without being notified.
Notifications run after the visitor's response (`ctx.waitUntil`) and never affect it. At most 25 subscribers per site.

## Turnstile

Canonical siteverify on create: `success === true`, `action === "register"`, and `hostname` one of the site's
own hosts (`<slug>.parroquia.app`, the host of `config.json` `dev.siteurl`, or `TURNSTILE_HOSTNAMES`).
Secret: `TURNSTILE_SECRET` (fails closed with 503 when unset). Every one of those hosts must be listed in the
widget's domains in Cloudflare. The widget is explicitly rendered with `data-action="register"` by web-template.

## Never a false confirmation

A `201 { ok: true }` is returned only when the registration is really stored:
the sealed data must decrypt again, the INSERT must report exactly one written row, and that row must be
read back. Otherwise the visitor gets a `5xx` (and no email, no organizer notification). Edits and
cancellations are confirmed only if a row actually changed (`404` otherwise). A honeypot hit gets a `400`,
never a fake success (autofill can fill hidden fields). The confirmation email is retried once on transient
failures; if it still fails the response is `201` with `emailSent: false`, and the form says the
registration is saved but the email could not be sent. The form also requires `ok: true` (and an `id`)
in the response before showing success.

## Confirmation email branding

The confirmation sent to the visitor wears the **site's own branding**: sender display name, logo and
button colour come from the slug's `config.json` (`info.title`, `theme.icon` (or `icon`), `theme.accentHue`),
read server-side in the same R2 read that resolves the allowed hostnames. Fallbacks: the slug as a title,
an initial on the accent colour when there is no usable icon (absolute `https`, not SVG), hue 200. The
sender address stays `no-reply@parroquia.app` (SPF/DKIM), only the display name changes. Branding is
**never** accepted from the request body: the endpoint is open and mails a caller-chosen address.
Emails to editors (magic links, organizer notifications, stats) keep the Parroquia App branding.
Code: `src/branding.js`.

## Other protections

Honeypot field `website`; max 5 registrations per email per hour; field-length caps; `consent: true` required;
the edit link in the email only ever points at one of the site's own hosts.

## Retention

The daily cron deletes registrations not updated for `REG_RETENTION_DAYS` days (default 365).

## Setup checklist

1. `npx wrangler d1 execute parroquia-registrations --remote --file=migrations/0001_registrations.sql` (already applied)
2. Secrets: `REG_KEY`, `TURNSTILE_SECRET` (optional: `TURNSTILE_HOSTNAMES`)
3. `npx wrangler deploy`
4. Cloudflare dashboard: add CORS for `PUT`/`DELETE` on `api.parroquia.app/api/register*` if the zone rule only lists the current methods.
