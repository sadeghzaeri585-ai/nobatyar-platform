import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { bad, AppError } from './errors.js';
import { normalizePhone } from './phone.js';

const SESSION_MS = 12 * 3600 * 1000;
export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 32).toString('hex')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const h = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32), want = Buffer.from(hashHex, 'hex');
  return h.length === want.length && timingSafeEqual(h, want);
}
export const sha = t => createHash('sha256').update(t).digest('hex');

export function createUser(db, { businessId, phone, name, password, role = 'owner' }) {
  const p = normalizePhone(phone);
  if (!p) throw bad('bad_phone', 'Invalid phone number');
  if (typeof password !== 'string' || password.length < 8) throw bad('weak_password', 'Password must be at least 8 characters');
  return Number(db.prepare('INSERT INTO users(business_id,phone,name,pass_hash,role) VALUES(?,?,?,?,?)')
    .run(businessId, p, name, hashPassword(password), role).lastInsertRowid);
}

/** Simple in-memory limiter: max 5 failed logins per phone+ip per 15 min. Use a shared store (Redis) when running several servers. */
export function makeLimiter(max = 5, windowMs = 15 * 60000) {
  const hits = new Map();
  return {
    check(key, now) { const a = (hits.get(key) || []).filter(t => now - t < windowMs); hits.set(key, a); if (a.length >= max) throw new AppError(429, 'too_many_attempts', 'Too many failed attempts; try again later'); },
    fail(key, now) { hits.set(key, [...(hits.get(key) || []), now]); },
    reset(key) { hits.delete(key); },
  };
}
/** Fixed-window request limiter per key (usually the client IP). In-memory: use a shared store when running several servers. */
export function makeRateLimit(max, windowMs) {
  const hits = new Map();
  return {
    hit(key, now) {
      let w = hits.get(key);
      if (!w || now - w.start >= windowMs) { w = { start: now, n: 0 }; hits.set(key, w); }
      if (++w.n > max) throw new AppError(429, 'too_many_attempts', 'Too many requests; try again later');
      if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    },
  };
}
// A dummy hash so unknown phones cost the same time as wrong passwords (no user enumeration by timing).
export const DUMMY = hashPassword('dummy-password-for-timing');

export function login(db, limiter, { phone, password }, ip, now = Date.now()) {
  const p = normalizePhone(phone || '');
  const key = `${p || phone}|${ip}`;
  limiter.check(key, now);
  const u = p ? db.prepare('SELECT * FROM users WHERE phone=? AND active=1').get(p) : null;
  const ok = verifyPassword(String(password || ''), u ? u.pass_hash : DUMMY) && u;
  if (!ok) { limiter.fail(key, now); throw new AppError(401, 'bad_credentials', 'Phone or password is incorrect'); }
  limiter.reset(key);
  return createSession(db, u, now);
}
/** Opens a panel session for a users row (after a password or an SMS-code login). */
export function createSession(db, u, now = Date.now()) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(user_id,token_hash,expires_ms) VALUES(?,?,?)').run(u.id, sha(token), now + SESSION_MS);
  return { token, user: { id: u.id, name: u.name, role: u.role, businessId: u.business_id } };
}
/**
 * Sessions reach the server two ways: the panel pages use an HttpOnly cookie that page scripts cannot read (N4), and
 * scripts, tests and API clients send "Authorization: Bearer <token>". A valid Bearer header wins.
 */
export const SESSION_COOKIE = 'ny_sess';
export const SESSION_MAX_AGE_SEC = SESSION_MS / 1000;
export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
export function sessionToken(req, cookieName) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (m) return { token: m[1], via: 'bearer' };
  const c = readCookie(req, cookieName);
  return c && /^[a-f0-9]{64}$/.test(c) ? { token: c, via: 'cookie' } : null;
}
/** Set-Cookie value for a session (empty token = delete it). Strict SameSite: no other site can send it along. */
export function sessionCookie(name, token, { maxAgeSec, path = '/api', secure = false }) {
  return `${name}=${token || ''}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=${token ? Math.floor(maxAgeSec) : 0}${secure ? '; Secure' : ''}`;
}
export function authenticate(db, req, now = Date.now()) {
  const t = sessionToken(req, SESSION_COOKIE);
  if (!t) throw new AppError(401, 'unauthenticated', 'Login required');
  const row = db.prepare(`SELECT u.id,u.name,u.role,u.business_id businessId FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_ms>? AND u.active=1`).get(sha(t.token), now);
  if (!row) throw new AppError(401, 'unauthenticated', 'Session expired; please login again');
  return Object.defineProperty(row, 'via', { value: t.via }); // not enumerable: never sent back in /me
}
export function logout(db, req) {
  const t = sessionToken(req, SESSION_COOKIE);
  if (t) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(t.token));
}
