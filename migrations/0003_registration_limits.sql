-- Capacity limits and waiting list of event registrations (src/registration-capacity.js,
-- src/registration-waitlist.js). The worker also applies both on first use, so running this by
-- hand is optional:
--   npx wrangler d1 execute parroquia-registrations --remote --file=migrations/0003_registration_limits.sql
-- (If `choices` already exists the ALTER fails with "duplicate column name": that is fine.)

-- Chosen option of every limited "choice" question: {"<questionId>":"<option label>"}.
-- Not personal data; lets a single INSERT/UPDATE check a limit atomically.
ALTER TABLE registrations ADD COLUMN choices TEXT;

CREATE TABLE IF NOT EXISTS registration_waitlist (
  id          TEXT PRIMARY KEY,
  site        TEXT NOT NULL,
  event_key   TEXT NOT NULL,
  event_label TEXT,
  people      INTEGER NOT NULL,
  email_hmac  TEXT NOT NULL,   -- HMAC(email): de-duplication and rate limiting only
  iv          TEXT NOT NULL,   -- AES-GCM IV (base64)
  data        TEXT NOT NULL,   -- AES-GCM ciphertext of { name, phone, email, extra, lang }
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wl_site_event ON registration_waitlist(site, event_key);
