// Platform administrators (Nobatyar staff who moderate reviews). Separate table and sessions from business owners,
// so an owner token can never reach /api/platform/* and an admin account has no business of its own.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { AppError, bad } from './errors.js';
import { normalizePhone } from './phone.js';
import { DUMMY, hashPassword, sessionToken, sha, verifyPassword } from './auth.js';

const SESSION_MS = 8 * 3600 * 1000;
// Its own cookie, sent only to /api/platform, so an admin session never rides along on owner-panel requests (and back).
export const ADMIN_COOKIE = 'ny_admin';
export const ADMIN_MAX_AGE_SEC = SESSION_MS / 1000;

export function createPlatformAdmin(db, { phone, name, password }) {
  const p = normalizePhone(phone || '');
  if (!p) throw bad('bad_phone', 'Invalid phone number');
  if (typeof password !== 'string' || password.length < 12) throw bad('weak_password', 'Admin password must be at least 12 characters');
  return Number(db.prepare('INSERT INTO platform_admins(phone,name,pass_hash) VALUES(?,?,?)').run(p, String(name || 'مدیر').slice(0, 60), hashPassword(password)).lastInsertRowid);
}
export function platformLogin(db, limiter, { phone, password }, ip, now = Date.now()) {
  const p = normalizePhone(phone || '');
  const key = `pa|${p || phone}|${ip}`;
  limiter.check(key, now);
  const a = p ? db.prepare('SELECT * FROM platform_admins WHERE phone=? AND active=1').get(p) : null;
  const ok = verifyPassword(String(password || ''), a ? a.pass_hash : DUMMY) && a;
  if (!ok) { limiter.fail(key, now); throw new AppError(401, 'bad_credentials', 'Phone or password is incorrect'); }
  limiter.reset(key);
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO admin_sessions(admin_id,token_hash,expires_ms) VALUES(?,?,?)').run(a.id, sha(token), now + SESSION_MS);
  return { token, admin: { id: a.id, name: a.name } };
}
export function platformAuth(db, req, now = Date.now()) {
  const t = sessionToken(req, ADMIN_COOKIE);
  if (!t) throw new AppError(401, 'unauthenticated', 'Login required');
  const row = db.prepare('SELECT a.id, a.name FROM admin_sessions s JOIN platform_admins a ON a.id=s.admin_id WHERE s.token_hash=? AND s.expires_ms>? AND a.active=1').get(sha(t.token), now);
  if (!row) throw new AppError(401, 'unauthenticated', 'Session expired; please login again');
  return Object.defineProperty(row, 'via', { value: t.via });
}
export function platformLogout(db, req) {
  const t = sessionToken(req, ADMIN_COOKIE);
  if (t) db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(sha(t.token));
}

// CLI: ADMIN_PHONE=09.. ADMIN_PASSWORD=... [ADMIN_NAME=..] npm run admin:create
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { openDb } = await import('./db.js');
  const db = openDb(process.env.DB_PATH || './nobatyar.db');
  const id = createPlatformAdmin(db, { phone: process.env.ADMIN_PHONE, name: process.env.ADMIN_NAME, password: process.env.ADMIN_PASSWORD });
  console.log(`Platform admin #${id} created for ${process.env.ADMIN_PHONE}`);
}
