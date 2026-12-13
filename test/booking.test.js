import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { getAvailability, getBusiness, getService } from '../src/availability.js';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/booking.js';
import { normalizePhone } from '../src/phone.js';
import { localToUtcMs, utcMsToLocal } from '../src/time.js';
import { runDueReminders } from '../src/notifier.js';
import { defaultAdapters } from '../src/channels/index.js';

const NOW = Date.parse('2026-12-02T05:00:00Z'); // Wed
const SAT = '2026-12-05'; // a Saturday (working day), Friday is off
const FRI = '2026-12-04';
function setup() { const db = openDb(); seedSalon(db); return db; }
const slot = (db, svcId, date, staff) => { const b = getBusiness(db, 'leila'); return getAvailability(db, b, getService(db, b.id, svcId), date, staff, NOW); };
const book = (db, over = {}) => createBooking(db, 'leila', { serviceId: 1, name: 'مریم', phone: '09121111111', start: localToUtcIso(SAT, 600), ...over }, NOW);
const localToUtcIso = (d, m) => new Date(localToUtcMs(d, m, 'Asia/Tehran')).toISOString();

test('Tehran time conversion: 10:00 local = 06:30 UTC (UTC+3:30, no DST)', () => {
  assert.equal(localToUtcIso(SAT, 600), '2026-12-05T06:30:00.000Z');
  assert.deepEqual(utcMsToLocal(Date.parse('2026-12-05T06:30:00Z'), 'Asia/Tehran'), { date: SAT, time: '10:00' });
});
test('phone normalisation (Persian digits, 09, +98, 0098; rejects junk)', () => {
  for (const p of ['09121234567', '۰۹۱۲۱۲۳۴۵۶۷', '+989121234567', '00989121234567', '0912 123 4567']) assert.equal(normalizePhone(p), '+989121234567');
  assert.equal(normalizePhone('02112345678'), null); assert.equal(normalizePhone('abc'), null); assert.equal(normalizePhone('+971501234567'), '+971501234567');
});
test('availability: working day has slots, Friday has none', () => {
  assert.ok(slot(db0(), 1, SAT).length > 10);
  assert.equal(slot(db0(), 1, FRI).length, 0);
});
function db0() { return setup(); }
test('availability respects service eligibility (manicure only with Sara)', () => {
  const s = slot(setup(), 2, SAT); assert.ok(s.length && s.every(x => x.staffIds.length === 1 && x.staffIds[0] === 2));
});
test('booking removes the slot and blocks overlap', () => {
  const db = setup();
  const { booking } = book(db);
  assert.equal(booking.status, 'confirmed');
  const times = slot(db, 1, SAT, 1).map(s => s.time);
  assert.ok(!times.includes('10:00') && !times.includes('09:30')); // 09:30-10:15 overlaps 10:00-10:45
  assert.ok(times.includes('09:00') && times.includes('10:45'));
});
test('double booking the same slot: second person is auto-assigned the other stylist, third is rejected', () => {
  const db = setup();
  const a = book(db), b = book(db, { phone: '09122222222', name: 'سارا' });
  assert.notEqual(a.booking.staff_id, b.booking.staff_id);
  assert.throws(() => book(db, { phone: '09123333333', name: 'نگار' }), e => e.code === 'slot_taken');
});
test('rejects bad input, outside working hours, too soon, too far', () => {
  const db = setup();
  assert.throws(() => book(db, { phone: '123' }), e => e.code === 'bad_phone');
  assert.throws(() => book(db, { name: 'x' }), e => e.code === 'bad_name');
  assert.throws(() => book(db, { start: localToUtcIso(SAT, 7 * 60) }), e => e.code === 'slot_taken');
  assert.throws(() => book(db, { start: localToUtcIso(SAT, 17 * 60 + 30) }), e => e.code === 'slot_taken'); // would end 18:15
  assert.throws(() => book(db, { start: localToUtcIso(FRI, 600) }), e => e.code === 'slot_taken');
  assert.throws(() => book(db, { start: new Date(NOW + 30 * 60000).toISOString() }), e => e.code === 'too_soon');
  assert.throws(() => book(db, { start: new Date(NOW + 90 * 86400000).toISOString() }), e => e.code === 'too_far');
  assert.throws(() => book(db, { channel: 'fax' }), e => e.code === 'bad_channel');
});
test('cancel needs the right token, frees the slot, and respects the cutoff', () => {
  const db = setup(); const { booking, token } = book(db);
  assert.throws(() => cancelBooking(db, booking.id, 'wrong', NOW), e => e.code === 'bad_token');
  assert.equal(cancelBooking(db, booking.id, token, NOW).status, 'cancelled');
  assert.ok(slot(db, 1, SAT, 1).some(s => s.time === '10:00'));
  const late = book(db);
  const lateNow = Date.parse(localToUtcIso(SAT, 600)) - 60 * 60000; // 1h before, cutoff is 2h
  assert.throws(() => cancelBooking(db, late.booking.id, late.token, lateNow), e => e.code === 'too_late_to_cancel');
});
test('reschedule moves the booking and its reminders; conflict is rejected', () => {
  const db = setup(); const a = book(db);
  book(db, { phone: '09122222222', start: localToUtcIso(SAT, 660) }); book(db, { phone: '09123333333', start: localToUtcIso(SAT, 660) });
  assert.throws(() => rescheduleBooking(db, a.booking.id, a.token, localToUtcIso(SAT, 660), NOW), e => e.code === 'slot_taken');
  const r = rescheduleBooking(db, a.booking.id, a.token, localToUtcIso(SAT, 840), NOW);
  assert.equal(utcMsToLocal(r.start_ms, 'Asia/Tehran').time, '14:00');
  const rem = db.prepare('SELECT due_ms FROM reminders WHERE booking_id=?').all(a.booking.id);
  assert.equal(rem.length, 2); assert.ok(rem.every(x => x.due_ms < r.start_ms));
});
test('concurrent-style race: 5 attempts on one slot create exactly 2 bookings (2 stylists)', () => {
  const db = setup(); let ok = 0;
  for (let i = 0; i < 5; i++) { try { book(db, { phone: '0912000000' + i }); ok++; } catch (e) { assert.equal(e.code, 'slot_taken'); } }
  assert.equal(ok, 2);
});
test('reminders: sent once when due, not for cancelled bookings, logged as dry-run', async () => {
  const db = setup(); const a = book(db); const c = book(db, { phone: '09122222222' });
  cancelBooking(db, c.booking.id, c.token, NOW);
  const start = a.booking.start_ms, ad = defaultAdapters();
  assert.equal(await runDueReminders(db, ad, 'http://x', start - 25 * 3600000), 0);
  assert.equal(await runDueReminders(db, ad, 'http://x', start - 23 * 3600000), 1); // 24h reminder
  assert.equal(await runDueReminders(db, ad, 'http://x', start - 23 * 3600000), 0); // not twice
  assert.equal(await runDueReminders(db, ad, 'http://x', start - 1 * 3600000), 1);  // 2h reminder
  const n = db.prepare('SELECT * FROM notifications').all();
  assert.equal(n.length, 2); assert.ok(n[0].body.includes('http://x/m/') && n[0].to_addr === '+989121111111');
});
