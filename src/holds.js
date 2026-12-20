// Slot holds (M2). When an assistant proposes a time through MCP, the time is kept for a few minutes so the customer can
// confirm it on the booking page (phone check, deposit) without someone else taking it in between. The assistant never
// books: the hold only reserves, and only the booking page turns it into a booking. Abuse limits: a hold lives
// HOLD_MIN minutes, one requester may keep a few at once, one business at most a few in total; past a limit the
// proposal still returns a booking link, just without a hold.
import { createHash, randomBytes } from 'node:crypto';
import { tx } from './db.js';
import { getService } from './availability.js';
import { parseStart, pickStaff } from './booking.js';
import { conflict, notFound } from './errors.js';
import { utcMsToLocal } from './time.js';

const hash = t => createHash('sha256').update(String(t)).digest('hex');
const TOKEN_RE = /^[a-f0-9]{32}$/;

/** The live (unused, unexpired) hold with this token in this business, or null. */
export function findLiveHold(db, businessId, token, nowMs) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  return db.prepare('SELECT * FROM booking_holds WHERE token_hash=? AND business_id=? AND used_ms IS NULL AND expires_ms>?').get(hash(token), businessId, nowMs) || null;
}

/**
 * Keep one free time for a few minutes. Returns { held: true, token, expiresMs, staffId, start } or
 * { held: false, reason: 'hold_limit' } when a limit is reached. Throws slot_taken when the time is not free.
 */
export function createHold(db, { business, serviceId, start, requester, nowMs, holdMin = 10, perRequester = 2, perBusiness = 5 }) {
  const service = getService(db, business.id, serviceId);
  const startMs = parseStart(start, business, nowMs);
  const endMs = startMs + service.duration_min * 60000;
  return tx(db, () => {
    const staff = pickStaff(db, business, service, null, startMs, endMs, 0, { nowMs });
    if (!staff) throw conflict('slot_taken', 'This time is no longer available');
    const live = 'used_ms IS NULL AND expires_ms>?';
    const mine = db.prepare(`SELECT COUNT(*) n FROM booking_holds WHERE requester=? AND ${live}`).get(requester, nowMs).n;
    const theirs = db.prepare(`SELECT COUNT(*) n FROM booking_holds WHERE business_id=? AND ${live}`).get(business.id, nowMs).n;
    if (mine >= perRequester || theirs >= perBusiness) return { held: false, reason: 'hold_limit', start: new Date(startMs).toISOString() };
    const token = randomBytes(16).toString('hex');
    const expiresMs = nowMs + holdMin * 60000;
    db.prepare(`INSERT INTO booking_holds(business_id,service_id,staff_id,start_ms,end_ms,token_hash,source,requester,created_ms,expires_ms)
      VALUES(?,?,?,?,?,?,'mcp',?,?,?)`).run(business.id, service.id, staff.id, startMs, endMs, hash(token), requester, nowMs, expiresMs);
    return { held: true, token, expiresMs, staffId: staff.id, start: new Date(startMs).toISOString() };
  });
}

/** What the booking page needs to show a held time. Throws hold_not_found for an unknown, used or expired hold. */
export function holdView(db, business, token, nowMs) {
  const h = findLiveHold(db, business.id, token, nowMs);
  if (!h) throw notFound('hold_not_found', 'This proposed time has expired or was already used');
  const { date, time } = utcMsToLocal(h.start_ms, business.timezone);
  return { serviceId: h.service_id, staffId: h.staff_id, start: new Date(h.start_ms).toISOString(), date, time, expiresMs: h.expires_ms };
}

/** Drop holds that ended more than a day ago (used or expired); they no longer block anything. */
export const pruneHolds = (db, nowMs) => db.prepare('DELETE FROM booking_holds WHERE expires_ms<?').run(nowMs - 86400000).changes;
