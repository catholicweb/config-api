# Event registrations

Sign-ups for events, sent by the `web-template` event pages (`?register`). Code: `src/registration.js`,
routed from `src/worker.js`. (`README.md` stays the contract for everything else; the endpoint table
below is the contract for these routes.)

| Method | Path | Auth | Request | Response |
|--------|------|------|---------|----------|
| POST   | `/api/register` | Turnstile token in body | `{ site, event, eventLabel?, name, phone, email, people, notes?, consent: true, turnstile, lang?, pageUrl?, waitlist? }`: store an encrypted registration (`waitlist: true`: on the waiting list, see below) and email a confirmation with a personal edit link | `201 { ok, id, emailSent }` / `400/403/404/429/503` |
| GET    | `/api/register/:id?k=<secret>` | secret from the emailed link | load a registration for the edit form | `200 { ok, site, event, eventLabel, name, phone, email, people, notes, extra, waitlist, editor }` / `404/503` |
| PUT    | `/api/register/:id` | secret in body | `{ k, name, phone, email, people, notes?, extra?, waitlist? }`: update (`waitlist: false` only counts with an editor's link) | `200 { ok }` / `400/404/503` |
| DELETE | `/api/register/:id?k=<secret>` | secret from the emailed link | cancel | `200 { ok }` / `404/503` |
| GET    | `/sites/:slug/registrations` | `Bearer editor | admin` | optional `?event=<key>`, `?format=csv`: organizers read their decrypted sign-ups | `200 { ok, slug, total, waitlisted, people, registrations }` (`people` = confirmed places only; each registration has `waitlist`) / `401/403/503` |
| GET    | `/api/register/availability?site=&event=` | none (public, counts only) | what is left for an event | `200 { ok, closed: 'ended'\|'closed'\|null, max, taken, left, options: { [questionId]: { [label]: { left, full } } } }` |
| GET    | `/sites/:slug/registrations/:id/edit-link` | `Bearer editor | admin` | edit link for one registration, to fix it on a visitor's behalf | `200 { ok, link }` / `401/403/404/503` |
| GET    | `/sites/:slug/registrations/subscription` | `Bearer editor` | is the calling editor subscribed to organizer notifications? | `200 { ok, subscribed }` / `400/401/403/503` |
| PUT    | `/sites/:slug/registrations/subscription` | `Bearer editor` | subscribe the calling editor | `200 { ok, subscribed: true }` |
| DELETE | `/sites/:slug/registrations/subscription` | `Bearer editor` | unsubscribe | `200 { ok, subscribed: false }` |

## Limits, closing date and waiting list

An event (`config.calendar.events.list[]`, with its event type's `defaults` as fallback) can have:

- `registrationMax`: maximum number of **people** (empty = no limit, `0` = closed).
- `registrationEnd`: last day (`YYYY-MM-DD`, Spain time) on which new registrations are accepted.
- On a "choice" question, a limit after an option, `Label;45`. It works like a switch/case: a limit closes the
  group made of the options above it that have no limit yet, plus itself. `A`, `B;45`, `car;30` means A + B at most
  45 people together, car at most 30. Options after the last limit are unlimited. `Size M;45` is a group of one.

The limits are read from the site's `config.json` on the server, never from the request. They count people (the
"number of people" of each registration). A new registration over a limit gets `409 { code: 'full', availability }`.
A closed event (`registrationMax` 0 or past `registrationEnd`) works exactly like a full one: a normal registration gets
`409 { code: 'closed' | 'ended' }` and only the waiting list (`waitlist: true`) is accepted (edits and cancellations are
still allowed). Every extra question of the form is **required** (`400 { code: 'required' }`; an unticked checkbox counts
as an answer; editors fixing old registrations are not checked).
The check runs inside the `INSERT`/`UPDATE` statement itself (single statement on D1), so two people racing for the last
place cannot both get it. A visitor's edit is only checked when it takes more places than before (more people, or a
move into another limited group); an editor's edit (edit link from the editor) is never blocked.

The chosen option of limited questions is also kept in the plaintext column `registrations.choices`
(`{"<questionId>":"<option>"}`, not personal data), so the limit can be checked in SQL and the public availability
endpoint can count without decrypting. The `choices` and `waitlist` columns are created on first use
(`migrations/0003_registration_limits.sql`); older rows are filled in the first time an event with limits is used.

**Waiting list.** When something is full the form offers "let me know if a space frees up". That is a **normal
registration with a flag** (`POST /api/register` with `waitlist: true`; `registrations.waitlist = 1`): same fields, same
encryption, same edit link and confirmation email (worded as "waiting list, your place is not reserved"). It holds no
place: it bypasses the limits and is never counted (availability, the organizer notice's totals, `people` of the list).
Taking someone off the list: an editor opening the registration with the editor's edit link (`GET /api/register/:id`
returns `editor: true`) can save it with `waitlist: false`, never blocked by a limit (editors know best); the person
themselves can do it with the link of their own email (`waitlist: false` in the `PUT`) once the organizers tell them
there is room: it is checked like a new registration in the same statement (`409 full` if there is no room). A plain
edit keeps them on the list. The organizers decide who gets the freed places and call or write to them by hand. **Nothing is emailed automatically when a place frees up** (no cron, no trigger).
Organizers with the editor subscription get a "new waiting list entry" notice without personal data.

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
