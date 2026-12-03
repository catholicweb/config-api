-- Capacity limits and waiting list of event registrations (src/registration-capacity.js).
-- The worker adds both columns on first use, so running this by hand is optional:
--   npx wrangler d1 execute parroquia-registrations --remote --file=migrations/0003_registration_limits.sql
-- (If a column already exists the ALTER fails with "duplicate column name": that is fine.)

-- Chosen option of every limited "choice" question: {"<questionId>":"<option label>"}.
-- Not personal data; lets a single INSERT/UPDATE check a limit atomically.
ALTER TABLE registrations ADD COLUMN choices TEXT;

-- 1 = on the waiting list: a normal registration that holds no place and is not counted
-- until an editor unflags it.
ALTER TABLE registrations ADD COLUMN waitlist INTEGER NOT NULL DEFAULT 0;
