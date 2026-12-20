import { randomBytes } from 'node:crypto';
import { tx } from './db.js';
import { AppError, bad, conflict, forbidden, notFound } from './errors.js';
import { normalizePhone } from './phone.js';
import { eligibleStaff, getBusiness, getService, isStaffFree, withinWorkingHours } from './availability.js';
import { findLiveHold } from './holds.js';

export const CHANNELS = ['web', 'sms', 'bale', 'eitaa', 'telegram', 'whatsapp', 'phone', 'walkin', 'assistant'];
const REMINDERS = [['24h', 24 * 60], ['2h', 2 * 60]];

export function parseStart(start, business, nowMs, skipNotice = false) {
  const ms = Date.parse(start);
  if (!start || Number.isNaN(ms)) throw bad('bad_start', 'start must be an ISO timestamp');
  if (ms < nowMs + (skipNotice ? 0 : business.min_notice_min) * 60000) throw bad('too_soon', 'This time is too soon to book');
  if (ms > nowMs + business.max_days_ahead * 86400000) throw bad('too_far', 'This time is too far ahead');
  return ms;
}
export function pickStaff(db, business, service, staffId, startMs, endMs, ignoreId = 0, { nowMs = Date.now(), ignoreHoldId = 0 } = {}) {
  for (const st of eligibleStaff(db, business, service, staffId)) {
    if (withinWorkingHours(db, business, st.id, startMs, endMs) && isStaffFree(db, st.id, startMs, endMs, ignoreId, { nowMs, ignoreHoldId })) return st;
  }
  return null;
}
/**
 * The slot_taken error. When the only thing in the way is a live hold (a time an assistant proposed and is keeping for
 * a few minutes), it says so: { held: true, heldUntilMs } = when the time is free again. Same code and status as before.
 */
function slotTaken(db, business, service, staffId, startMs, endMs, nowMs) {
  let until = null;
  for (const st of eligibleStaff(db, business, service, staffId)) {
    if (!withinWorkingHours(db, business, st.id, startMs, endMs) || !isStaffFree(db, st.id, startMs, endMs, 0, { nowMs, ignoreHolds: true })) continue;
    const h = db.prepare('SELECT MAX(expires_ms) m FROM booking_holds WHERE staff_id=? AND used_ms IS NULL AND expires_ms>? AND start_ms<? AND end_ms>?').get(st.id, nowMs, endMs, startMs).m;
    if (h != null && (until === null || h < until)) until = h;
  }
  return until === null ? conflict('slot_taken', 'This time is no longer available')
    : new AppError(409, 'slot_taken', 'This time is held for a few minutes for another customer', { held: true, heldUntilMs: until });
}
function scheduleReminders(db, bookingId, startMs, nowMs) {
  for (const [kind, before] of REMINDERS) {
    const due = startMs - before * 60000;
    if (due > nowMs) db.prepare('INSERT INTO reminders(booking_id,kind,due_ms) VALUES(?,?,?)').run(bookingId, kind, due);
  }
}
export function getBooking(db, id) {
  const b = db.prepare(`SELECT bk.*, s.name AS service_name, s.duration_min, s.price, st.name AS staff_name,
      c.name AS customer_name, c.phone AS customer_phone, bz.slug AS slug FROM bookings bk
      JOIN businesses bz ON bz.id=bk.business_id
      JOIN services s ON s.id=bk.service_id JOIN staff st ON st.id=bk.staff_id JOIN customers c ON c.id=bk.customer_id WHERE bk.id=?`).get(id);
  if (!b) throw notFound('booking_not_found', 'Booking not found');
  return b;
}
export function publicView(b) {
  return { id: b.id, status: b.status, start: new Date(b.start_ms).toISOString(), end: new Date(b.end_ms).toISOString(),
    serviceId: b.service_id, slug: b.slug, durationMin: b.duration_min, service: b.service_name, staff: b.staff_name, price: b.price, customerName: b.customer_name, channel: b.channel, payStatus: b.pay_status };
}
function authorize(b, token) {
  if (!token || token !== b.token) throw forbidden('bad_token', 'Invalid booking token');
}

export function createBooking(db, slug, input, nowMs = Date.now(), { skipNotice = false, pendingPayment = false, createdBy = 'customer' } = {}) {
  const business = getBusiness(db, slug);
  const service = getService(db, business.id, Number(input.serviceId));
  const phone = normalizePhone(input.phone);
  if (!phone) throw bad('bad_phone', 'Invalid phone number');
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 80) throw bad('bad_name', 'Name must be 2-80 characters');
  const channel = input.channel || 'web';
  if (!CHANNELS.includes(channel)) throw bad('bad_channel', 'Unknown channel');
  const startMs = parseStart(input.start, business, nowMs, skipNotice);
  const endMs = startMs + service.duration_min * 60000;
  return tx(db, () => {
    // A live hold for exactly this business, service and time (from an assistant's proposal) lets its holder book it.
    const hold = input.holdToken ? findLiveHold(db, business.id, input.holdToken, nowMs) : null;
    const useHold = hold && hold.service_id === service.id && hold.start_ms === startMs && (!input.staffId || Number(input.staffId) === hold.staff_id);
    const staff = useHold
      ? pickStaff(db, business, service, hold.staff_id, startMs, endMs, 0, { nowMs, ignoreHoldId: hold.id })
      : pickStaff(db, business, service, input.staffId ? Number(input.staffId) : null, startMs, endMs, 0, { nowMs });
    if (!staff) throw slotTaken(db, business, service, useHold ? hold.staff_id : (input.staffId ? Number(input.staffId) : null), startMs, endMs, nowMs);
    db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?) ON CONFLICT(business_id,phone) DO UPDATE SET name=excluded.name').run(business.id, phone, name);
    const cust = db.prepare('SELECT id FROM customers WHERE business_id=? AND phone=?').get(business.id, phone);
    const token = randomBytes(16).toString('hex');
    const r = db.prepare('INSERT INTO bookings(business_id,staff_id,service_id,customer_id,start_ms,end_ms,channel,token,created_ms,pay_status,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(business.id, staff.id, service.id, cust.id, startMs, endMs, channel, token, nowMs, pendingPayment ? 'pending' : 'none', createdBy === 'owner' ? 'owner' : 'customer');
    const id = Number(r.lastInsertRowid);
    if (useHold) db.prepare('UPDATE booking_holds SET used_ms=?, booking_id=? WHERE id=?').run(nowMs, id, hold.id);
    if (!pendingPayment) scheduleReminders(db, id, startMs, nowMs); // paid bookings get reminders in markPaid()
    return { booking: getBooking(db, id), token, business };
  });
}
/** Deposit received: the booking is now real, so schedule its reminders. */
export function markPaid(db, id, nowMs = Date.now()) {
  const b = getBooking(db, id);
  db.prepare("UPDATE bookings SET pay_status='paid' WHERE id=?").run(id);
  scheduleReminders(db, id, b.start_ms, nowMs);
}
export function cancelBooking(db, id, token, nowMs = Date.now()) {
  return tx(db, () => {
    const b = getBooking(db, id); authorize(b, token);
    if (b.status !== 'confirmed') throw conflict('not_active', 'Booking is not active');
    const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id);
    if (b.start_ms - nowMs < business.cancel_cutoff_min * 60000) throw conflict('too_late_to_cancel', 'Cancellation window has passed; please contact the business');
    db.prepare("UPDATE bookings SET status='cancelled' WHERE id=?").run(id);
    db.prepare('DELETE FROM reminders WHERE booking_id=? AND sent_ms IS NULL').run(id);
    return getBooking(db, id);
  });
}
export function rescheduleBooking(db, id, token, newStart, nowMs = Date.now()) {
  return tx(db, () => {
    const b = getBooking(db, id); authorize(b, token);
    if (b.status !== 'confirmed') throw conflict('not_active', 'Booking is not active');
    const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id);
    if (b.start_ms - nowMs < business.cancel_cutoff_min * 60000) throw conflict('too_late_to_change', 'Change window has passed; please contact the business');
    const service = getService(db, business.id, b.service_id);
    const startMs = parseStart(newStart, business, nowMs), endMs = startMs + service.duration_min * 60000;
    const staff = pickStaff(db, business, service, b.staff_id, startMs, endMs, id, { nowMs }) || pickStaff(db, business, service, null, startMs, endMs, id, { nowMs });
    if (!staff) throw conflict('slot_taken', 'This time is no longer available');
    db.prepare('UPDATE bookings SET start_ms=?, end_ms=?, staff_id=? WHERE id=?').run(startMs, endMs, staff.id, id);
    db.prepare('DELETE FROM reminders WHERE booking_id=? AND sent_ms IS NULL').run(id);
    scheduleReminders(db, id, startMs, nowMs);
    return getBooking(db, id);
  });
}
