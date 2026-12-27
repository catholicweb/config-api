// Editor/MCP sessions and emailed 6-digit login codes, in AUTHDB.
// Only hashes are stored. A session lasts SESSION_TTL_MS since it was last used.
import { sha256Hex, generateToken } from './index.js';

const DAY = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * DAY;
export const ROTATE_AFTER_MS = 7 * DAY;
// How long a replaced token keeps working (other tabs, requests in flight).
export const ROTATE_GRACE_MS = DAY;

const CODE_ATTEMPTS = 5; // per emailed code
const DAILY_FAILS = 10; // per address, across codes

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, slug TEXT NOT NULL, via TEXT, client TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, replaces TEXT, superseded INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS login_codes (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, magic_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL, fails INTEGER NOT NULL, window_start INTEGER NOT NULL)',
];

export async function sessionsDb(env) {
  if (!env.AUTHDB) return null;
  for (const sql of SCHEMA) await env.AUTHDB.prepare(sql).run();
  return env.AUTHDB;
}

/** Mint a session and return its bearer token. */
export async function createSession(env, { email, slug, via = null, client = null, replaces = null, token = generateToken() }) {
  const db = await sessionsDb(env);
  const now = Date.now();
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
  await db
    .prepare('INSERT INTO sessions (hash, email, slug, via, client, created_at, expires_at, replaces) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256Hex(token), email, slug, via, client, now, now + SESSION_TTL_MS, replaces)
    .run();
  return token;
}

/** The live session behind `token`, or null. Using a session extends it. */
export async function findSession(env, token) {
  const db = await sessionsDb(env);
  if (!db || !token) return null;
  const now = Date.now();
  const row = await db
    .prepare('SELECT * FROM sessions WHERE hash = ? AND expires_at > ?')
    .bind(await sha256Hex(token), now)
    .first();
  if (!row) return null;
  // First use of a rotated token proves the client has it: retire the old one.
  if (row.replaces) {
    await db
      .prepare('UPDATE sessions SET superseded = 1, expires_at = MIN(expires_at, ?) WHERE hash = ?')
      .bind(now + ROTATE_GRACE_MS, row.replaces)
      .run();
    await db.prepare('UPDATE sessions SET replaces = NULL WHERE hash = ?').bind(row.hash).run();
  }
  // Slide the expiry, writing at most once a day.
  if (!row.superseded && row.expires_at - now < SESSION_TTL_MS - DAY) {
    await db.prepare('UPDATE sessions SET expires_at = ? WHERE hash = ?').bind(now + SESSION_TTL_MS, row.hash).run();
  }
  return row;
}

/**
 * A replacement token for an editor session older than ROTATE_AFTER_MS, else
 * null. The old token keeps working until the new one is used, so a lost
 * response never signs anyone out.
 */
export async function rotateSession(env, session) {
  if (session.via === 'mcp' || session.superseded || Date.now() - session.created_at < ROTATE_AFTER_MS) return null;
  return createSession(env, { email: session.email, slug: session.slug, replaces: session.hash });
}

/** Sign out: this token, and any rotation of it that was never used. */
export async function deleteSession(env, hash) {
  const db = await sessionsDb(env);
  await db.prepare('DELETE FROM sessions WHERE hash = ? OR replaces = ?').bind(hash, hash).run();
}

/** Revoke by slug, email, or both. */
export async function revokeSessions(env, { email = null, slug = null }) {
  const db = await sessionsDb(env);
  if (!db || (!email && !slug)) return;
  await db
    .prepare('DELETE FROM sessions WHERE (?1 IS NULL OR email = ?1) AND (?2 IS NULL OR slug = ?2)')
    .bind(email, slug)
    .run();
}

const codeHashOf = (email, code) => sha256Hex(`${email}:${code}`);

export function generateLoginCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
}

/** Record the code emailed next to a magic link. Only the latest one works. */
export async function saveLoginCode(env, { email, code, magicHash, expiresAt }) {
  const db = await sessionsDb(env);
  const now = Date.now();
  await db
    .prepare(
      'INSERT INTO login_codes (email, code_hash, magic_hash, expires_at, attempts, fails, window_start) VALUES (?1, ?2, ?3, ?4, 0, 0, ?5) ' +
        'ON CONFLICT(email) DO UPDATE SET code_hash = ?2, magic_hash = ?3, expires_at = ?4, attempts = 0, ' +
        'fails = CASE WHEN window_start < ?6 THEN 0 ELSE fails END, window_start = CASE WHEN window_start < ?6 THEN ?5 ELSE window_start END',
    )
    .bind(email, await codeHashOf(email, code), magicHash, expiresAt, now, now - DAY)
    .run();
}

/** Check a typed code. Returns the hash of its magic link, or null. Single use. */
export async function useLoginCode(env, email, code) {
  const db = await sessionsDb(env);
  // Count the attempt before comparing, so parallel guesses cannot beat the limit.
  const row = await db
    .prepare(
      'UPDATE login_codes SET attempts = attempts + 1, fails = fails + 1 WHERE email = ? AND expires_at > ? AND attempts < ? AND fails < ? RETURNING code_hash, magic_hash',
    )
    .bind(email, Date.now(), CODE_ATTEMPTS, DAILY_FAILS)
    .first();
  if (!row || row.code_hash !== (await codeHashOf(email, code))) return null;
  const claimed = await db.prepare('DELETE FROM login_codes WHERE email = ? AND code_hash = ?').bind(email, row.code_hash).run();
  return claimed.meta.changes === 1 ? row.magic_hash : null;
}

/** The magic link was used: its code dies with it. */
export async function dropLoginCode(env, magicHash) {
  const db = await sessionsDb(env);
  await db.prepare('DELETE FROM login_codes WHERE magic_hash = ?').bind(magicHash).run();
}
