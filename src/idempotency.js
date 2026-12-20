// Idempotency keys for write requests that a client (browser, agent, partner system) may retry.
// The first request with a key runs; a retry with the same key and the same body gets the stored response back
// instead of creating a second booking. Keys are scoped per business and kept for 24 hours.
import { createHash } from 'node:crypto';
import { AppError } from './errors.js';

const TTL_MS = 24 * 3_600_000;
const STALE_MS = 2 * 60_000;
const KEY_RE = /^[A-Za-z0-9_\-:.]{8,100}$/;

const fingerprint = request => createHash('sha256').update(JSON.stringify(request)).digest('hex');

/**
 * Run `run()` at most once per (businessId, key). Returns { status, body, replayed }.
 * Without a key it just runs. The check and the "pending" insert happen in the same synchronous step,
 * so two concurrent requests with one key cannot both start.
 */
export async function withIdempotency(db, { businessId, key, request, now, status = 201 }, run) {
  if (key === undefined || key === null || key === '') return { status, body: await run(), replayed: false };
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new AppError(400, 'bad_idempotency_key', 'Idempotency-Key must be 8-100 characters: letters, digits, _ - : .');
  db.prepare('DELETE FROM idempotency_keys WHERE created_ms < ?').run(now - TTL_MS);
  const hash = fingerprint(request);
  let row = db.prepare('SELECT * FROM idempotency_keys WHERE business_id=? AND key=?').get(businessId, key);
  // A 'pending' row older than STALE_MS is left over from a crash or restart mid-request: let the retry run.
  if (row && row.state === 'pending' && now - row.created_ms > STALE_MS) { db.prepare('DELETE FROM idempotency_keys WHERE id=?').run(row.id); row = null; }
  if (row) {
    if (row.request_hash !== hash) throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request');
    if (row.state === 'pending') throw new AppError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running');
    return { status: row.http_status, body: JSON.parse(row.response), replayed: true };
  }
  const id = db.prepare("INSERT INTO idempotency_keys(business_id, key, request_hash, state, created_ms) VALUES(?,?,?,'pending',?)")
    .run(businessId, key, hash, now).lastInsertRowid;
  let body;
  try { body = await run(); }
  catch (e) { db.prepare('DELETE FROM idempotency_keys WHERE id=?').run(id); throw e; } // a failed attempt may be retried with the same key
  db.prepare("UPDATE idempotency_keys SET state='done', http_status=?, response=? WHERE id=?").run(status, JSON.stringify(body), id);
  return { status, body, replayed: false };
}
