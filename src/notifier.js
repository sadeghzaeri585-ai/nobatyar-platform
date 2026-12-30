import { confirmationText, reminderText, cancelText, reviewRequestText } from './messages.js';
import { REVIEW_WINDOW_MS } from './reviews.js';
import { whatsappLink } from './channels/index.js';
import { mayMessage } from './consents.js';

/** Pick where to message the customer: the channel they booked from if it can send, else SMS. */
export function pickChannel(booking, adapters) {
  return adapters[booking.channel] ? booking.channel : 'sms';
}
async function deliver(db, adapters, business, booking, body, nowMs) {
  const channel = pickChannel(booking, adapters);
  let status = 'sent';
  let why = '';
  try { const r = await adapters[channel].send({ to: booking.customer_phone, body }); if (!r.ok) { status = 'failed'; why = r.error || 'provider rejected'; } }
  catch (e) { status = 'failed'; why = e.message; }
  if (status === 'failed') console.error(`[${channel}] send FAILED to ${booking.customer_phone}: ${why}`);
  else if (channel === 'sms' && !adapters[channel].dryRun) console.log(`[sms] sent to ${booking.customer_phone}`);
  db.prepare('INSERT INTO notifications(business_id,booking_id,channel,to_addr,body,status,created_ms) VALUES(?,?,?,?,?,?,?)')
    .run(business.id, booking.id, channel, booking.customer_phone, body, status, nowMs);
  return status;
}
export const manageLink = (baseUrl, booking, token) => `${baseUrl}/m/${booking.id}?t=${token}`;

export async function notifyConfirmation(db, adapters, business, booking, token, baseUrl, nowMs = Date.now()) {
  return deliver(db, adapters, business, booking, confirmationText(booking, business, manageLink(baseUrl, booking, token)), nowMs);
}
export async function notifyCancel(db, adapters, business, booking, nowMs = Date.now()) {
  return deliver(db, adapters, business, booking, cancelText(booking, business), nowMs);
}
/** Sends every due, unsent reminder for still-confirmed bookings. Call this every minute (cron / setInterval). */
export async function runDueReminders(db, adapters, baseUrl, nowMs = Date.now()) {
  const due = db.prepare(`SELECT r.id rid, r.kind, bk.id bid, bk.token FROM reminders r JOIN bookings bk ON bk.id=r.booking_id
    WHERE r.sent_ms IS NULL AND r.kind IN ('24h','2h') AND r.due_ms<=? AND bk.status='confirmed' AND bk.start_ms>?`).all(nowMs, nowMs);
  let sent = 0;
  for (const d of due) {
    const b = db.prepare(`SELECT bk.*, s.name service_name, c.phone customer_phone FROM bookings bk
      JOIN services s ON s.id=bk.service_id JOIN customers c ON c.id=bk.customer_id WHERE bk.id=?`).get(d.bid);
    // The customer stopped service messages for this business (N10): drop the reminder, send nothing.
    if (!mayMessage(db, b.business_id, b.customer_id, 'service')) { db.prepare('DELETE FROM reminders WHERE id=?').run(d.rid); continue; }
    const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id);
    const status = await deliver(db, adapters, business, b, reminderText(b, business, d.kind, manageLink(baseUrl, b, d.token)), nowMs);
    if (status === 'sent') { db.prepare('UPDATE reminders SET sent_ms=? WHERE id=?').run(nowMs, d.rid); sent++; }
  }
  return sent;
}
/** Sends the one-time "how was it?" message for completed, not-yet-reviewed bookings whose request is due. */
export async function runReviewRequests(db, adapters, baseUrl, nowMs = Date.now()) {
  const due = db.prepare(`SELECT r.id rid, bk.id bid FROM reminders r JOIN bookings bk ON bk.id=r.booking_id
    WHERE r.kind='review' AND r.sent_ms IS NULL AND r.due_ms<=? AND bk.status='completed'
    AND NOT EXISTS(SELECT 1 FROM reviews v WHERE v.booking_id=bk.id)`).all(nowMs);
  let sent = 0;
  for (const d of due) {
    const b = db.prepare(`SELECT bk.*, s.name service_name, c.phone customer_phone FROM bookings bk
      JOIN services s ON s.id=bk.service_id JOIN customers c ON c.id=bk.customer_id WHERE bk.id=?`).get(d.bid);
    if (nowMs > (b.completed_ms ?? b.end_ms) + REVIEW_WINDOW_MS) { db.prepare('DELETE FROM reminders WHERE id=?').run(d.rid); continue; } // window closed: never send late
    if (!mayMessage(db, b.business_id, b.customer_id, 'service')) { db.prepare('DELETE FROM reminders WHERE id=?').run(d.rid); continue; } // opted out (N10)
    const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id);
    const status = await deliver(db, adapters, business, b, reviewRequestText(b, business, manageLink(baseUrl, b, b.token) + '#review'), nowMs);
    if (status === 'sent') { db.prepare('UPDATE reminders SET sent_ms=? WHERE id=?').run(nowMs, d.rid); sent++; }
  }
  return sent;
}
export function bookingWhatsAppLink(business, booking) {
  return whatsappLink(business.whatsapp, `سلام، درباره‌ی نوبت شماره ${booking.id} (${booking.service_name}) پیام می‌دهم.`);
}
