import { localToUtcMs, weekdayOf, utcMsToLocal, isDate } from './time.js';
import { bad, notFound } from './errors.js';

export function getBusiness(db, slug) {
  const b = db.prepare('SELECT * FROM businesses WHERE slug=?').get(slug);
  // A business the owner has not published (or has taken offline) is invisible to the public, exactly like a missing one.
  if (!b || b.status === 'draft') throw notFound('business_not_found', 'Business not found');
  return b;
}
export function getService(db, businessId, serviceId) {
  const s = db.prepare('SELECT * FROM services WHERE id=? AND business_id=? AND active=1').get(serviceId, businessId);
  if (!s) throw notFound('service_not_found', 'Service not found');
  return s;
}
export function eligibleStaff(db, business, service, staffId) {
  const rows = db.prepare(`SELECT st.* FROM staff st JOIN staff_services ss ON ss.staff_id=st.id
    WHERE st.business_id=? AND st.active=1 AND ss.service_id=? ${staffId ? 'AND st.id=?' : ''} ORDER BY st.id`)
    .all(...(staffId ? [business.id, service.id, staffId] : [business.id, service.id]));
  if (staffId && !rows.length) throw notFound('staff_not_found', 'This staff member does not perform that service');
  return rows;
}
/**
 * True if [startMs,endMs) is free for this staff member: no booking, no time off, and no live hold (M2: a time an
 * assistant proposed and is keeping for a few minutes). ignoreHoldId lets the holder of that hold see and book it.
 */
export function isStaffFree(db, staffId, startMs, endMs, ignoreBookingId = 0, { nowMs = Date.now(), ignoreHoldId = 0, ignoreHolds = false } = {}) {
  const b = db.prepare(`SELECT 1 FROM bookings WHERE staff_id=? AND status='confirmed' AND id<>? AND start_ms<? AND end_ms>? LIMIT 1`)
    .get(staffId, ignoreBookingId, endMs, startMs);
  if (b) return false;
  if (ignoreHolds) return !db.prepare('SELECT 1 FROM time_off WHERE staff_id=? AND start_ms<? AND end_ms>? LIMIT 1').get(staffId, endMs, startMs);
  const hold = db.prepare('SELECT 1 FROM booking_holds WHERE staff_id=? AND used_ms IS NULL AND expires_ms>? AND id<>? AND start_ms<? AND end_ms>? LIMIT 1')
    .get(staffId, nowMs, ignoreHoldId, endMs, startMs);
  if (hold) return false;
  const t = db.prepare('SELECT 1 FROM time_off WHERE staff_id=? AND start_ms<? AND end_ms>? LIMIT 1').get(staffId, endMs, startMs);
  return !t;
}
/** Is [startMs, startMs+duration) inside the staff member's working hours on that local day? */
export function withinWorkingHours(db, business, staffId, startMs, endMs) {
  const { date, time } = utcMsToLocal(startMs, business.timezone);
  const [h, m] = time.split(':').map(Number);
  const startMin = h * 60 + m, dur = Math.round((endMs - startMs) / 60000);
  return db.prepare('SELECT 1 FROM working_hours WHERE staff_id=? AND weekday=? AND start_min<=? AND end_min>=?')
    .get(staffId, weekdayOf(date), startMin, startMin + dur) != null;
}
/** Free start times for one local date. Returns [{ start (ISO), time ('HH:MM'), staffIds[] }]. */
export function getAvailability(db, business, service, date, staffId = null, nowMs = Date.now(), { ignoreHoldId = 0 } = {}) {
  if (!isDate(date)) throw bad('bad_date', 'date must be YYYY-MM-DD');
  const staff = eligibleStaff(db, business, service, staffId);
  const earliest = nowMs + business.min_notice_min * 60000;
  const latest = nowMs + business.max_days_ahead * 86400000;
  const out = new Map();
  for (const st of staff) {
    const hours = db.prepare('SELECT start_min, end_min FROM working_hours WHERE staff_id=? AND weekday=?').all(st.id, weekdayOf(date));
    for (const h of hours) {
      for (let min = h.start_min; min + service.duration_min <= h.end_min; min += business.slot_step_min) {
        const s = localToUtcMs(date, min, business.timezone), e = s + service.duration_min * 60000;
        if (s < earliest || s > latest || !isStaffFree(db, st.id, s, e, 0, { nowMs, ignoreHoldId })) continue;
        const key = new Date(s).toISOString();
        if (!out.has(key)) out.set(key, { start: key, time: utcMsToLocal(s, business.timezone).time, staffIds: [] });
        out.get(key).staffIds.push(st.id);
      }
    }
  }
  return [...out.values()].sort((a, b) => a.start.localeCompare(b.start));
}
