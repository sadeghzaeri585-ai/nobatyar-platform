// API keys for agents and partner systems. A key belongs to one business, carries a fixed list of scopes, is shown once
// (only its sha256 is stored) and can be revoked at any time. Keys never open the owner panel: /api/admin/* accepts
// panel sessions only. Format: nyk_ + 40 hex characters (160 random bits).
import { randomBytes } from 'node:crypto';
import { AppError, bad, notFound } from '../errors.js';
import { sha } from '../auth.js';

const KEY_RE = /^nyk_[a-f0-9]{40}$/;
const view = r => ({ id: r.id, name: r.name, prefix: r.prefix, scopes: JSON.parse(r.scopes), createdMs: r.created_ms, lastUsedMs: r.last_used_ms, revokedMs: r.revoked_ms });

export function createKey(db, { businessId, userId, name, scopes, allowed, now }) {
  const n = String(name ?? '').trim();
  if (!n || n.length > 60) throw bad('bad_key_name', 'Give the key a name (up to 60 characters)');
  if (!Array.isArray(scopes) || !scopes.length) throw bad('bad_scopes', 'Choose at least one scope');
  const list = [...new Set(scopes)];
  const unknown = list.filter(s => !allowed.includes(s));
  if (unknown.length) throw bad('bad_scopes', `Unknown scope: ${unknown.join(', ')}`);
  if (db.prepare('SELECT COUNT(*) n FROM api_keys WHERE business_id=? AND revoked_ms IS NULL').get(businessId).n >= 20) throw new AppError(409, 'too_many_keys', 'Revoke an old key first (20 active keys at most)');
  const secret = 'nyk_' + randomBytes(20).toString('hex');
  const id = db.prepare('INSERT INTO api_keys(business_id,name,prefix,key_hash,scopes,created_by,created_ms) VALUES(?,?,?,?,?,?,?)')
    .run(businessId, n, secret.slice(0, 12), sha(secret), JSON.stringify(list), userId, now).lastInsertRowid;
  return { ...view(db.prepare('SELECT * FROM api_keys WHERE id=?').get(id)), secret }; // the only time the secret is returned
}

export const listKeys = (db, businessId) => db.prepare('SELECT * FROM api_keys WHERE business_id=? ORDER BY id DESC').all(businessId).map(view);

export function revokeKey(db, { businessId, id, now }) {
  const r = db.prepare('SELECT * FROM api_keys WHERE id=? AND business_id=?').get(Number(id), businessId);
  if (!r) throw notFound('key_not_found', 'API key not found');
  if (!r.revoked_ms) db.prepare('UPDATE api_keys SET revoked_ms=? WHERE id=?').run(now, r.id);
  return view(db.prepare('SELECT * FROM api_keys WHERE id=?').get(r.id));
}

/** From `Authorization: Bearer nyk_…`. Returns { keyId, businessId, scopes } or throws 401. */
export function authenticateKey(db, req, now) {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!m || !KEY_RE.test(m[1])) throw new AppError(401, 'bad_api_key', 'Send a valid API key as Bearer token');
  const r = db.prepare('SELECT * FROM api_keys WHERE key_hash=?').get(sha(m[1]));
  if (!r || r.revoked_ms) throw new AppError(401, 'bad_api_key', 'This API key is not valid or was revoked');
  db.prepare('UPDATE api_keys SET last_used_ms=? WHERE id=?').run(now, r.id);
  return { keyId: r.id, businessId: r.business_id, scopes: JSON.parse(r.scopes) };
}
