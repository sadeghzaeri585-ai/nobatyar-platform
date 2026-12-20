// Deposit (بیعانه) logic: amounts, payment rows, callback handling. Gateway-agnostic.
import { tx } from '../db.js';
import { getBooking, markPaid } from '../booking.js';

export const MIN_TOMAN = 1000; // Zarinpal's minimum is 10,000 rial
export function depositAmount(business, service) {
  const pct = Number(business.deposit_percent) || 0;
  if (pct <= 0 || !service.price) return 0;
  const amt = Math.round(service.price * pct / 100 / 1000) * 1000; // round to whole 1,000 toman
  return amt >= MIN_TOMAN ? amt : 0;
}
export const toRial = toman => toman * 10;

/** Ask the gateway for a payment and remember it. On failure the booking is released. */
export async function startPayment(db, gateway, { booking, amountToman, baseUrl, now }) {
  const r = await gateway.request({
    amountRial: toRial(amountToman), description: `بیعانه نوبت ${booking.id} - ${booking.service_name}`,
    callbackUrl: `${baseUrl}/pay/callback`, mobile: booking.customer_phone,
  });
  if (!r.ok) { releaseBooking(db, booking.id, 'failed'); return r; }
  db.prepare("INSERT INTO payments(booking_id,gateway,authority,amount_toman,status,created_ms) VALUES(?,?,?,?,'pending',?)")
    .run(booking.id, gateway.name, r.authority, amountToman, now);
  return r;
}
function releaseBooking(db, id, payStatus) {
  db.prepare("UPDATE bookings SET status='cancelled', pay_status=? WHERE id=? AND pay_status='pending'").run(payStatus, id);
  db.prepare('DELETE FROM reminders WHERE booking_id=? AND sent_ms IS NULL').run(id);
}
/**
 * Called when the customer returns from the gateway. Never trusts the query string for the amount:
 * the amount verified is the one stored when the payment was created.
 * Returns { result: 'paid'|'failed'|'expired'|'unknown'|'error', booking? , token? }
 */
export async function handleCallback(db, gateway, { authority, status }, now) {
  const p = authority && db.prepare('SELECT * FROM payments WHERE authority=?').get(String(authority));
  if (!p) return { result: 'unknown' };
  let b = getBooking(db, p.booking_id);
  const token = b.token;
  if (p.status === 'paid') return { result: 'paid', booking: b, token, again: true };
  if (status !== 'OK') {
    db.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='pending'").run(p.id);
    releaseBooking(db, b.id, 'failed');
    return { result: 'failed', booking: getBooking(db, b.id), token };
  }
  if (b.status === 'cancelled') return { result: 'expired', booking: b, token }; // hold expired before the customer paid: do not verify/capture
  const v = await gateway.verify({ amountRial: toRial(p.amount_toman), authority: p.authority });
  if (!v.ok) {
    if (v.retry) return { result: 'error', booking: b, token }; // network problem: leave pending so the customer can reload the callback
    db.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='pending'").run(p.id);
    releaseBooking(db, b.id, 'failed');
    return { result: 'failed', booking: getBooking(db, b.id), token, error: v.error };
  }
  // Two callbacks for the same payment can both reach this point while verify() is awaited (double click, reload,
  // gateway retry). Only the one that moves the row from 'pending' to 'paid' schedules reminders and sends the confirmation.
  const first = tx(db, () => {
    const r = db.prepare("UPDATE payments SET status='paid', ref_id=?, paid_ms=? WHERE id=? AND status='pending'").run(v.refId, now, p.id);
    if (r.changes !== 1) return false;
    markPaid(db, b.id, now);
    return true;
  });
  if (!first) {
    const cur = db.prepare('SELECT status FROM payments WHERE id=?').get(p.id).status;
    if (cur === 'paid') return { result: 'paid', booking: getBooking(db, b.id), token, again: true };
    // The hold expired while verify() was running: the gateway captured money for a released slot. Flag it for a manual refund.
    console.error(`[payments] payment ${p.id} verified (ref ${v.refId}) after it became '${cur}'; booking ${b.id} was released, refund needed`);
    return { result: 'expired', booking: getBooking(db, b.id), token, refId: v.refId };
  }
  return { result: 'paid', booking: getBooking(db, b.id), token, refId: v.refId };
}
/** Cancel bookings whose deposit was never paid within ttlMin so the slot is free again. */
export function expirePending(db, now, ttlMin = 15) {
  const cut = now - ttlMin * 60000;
  const ids = db.prepare("SELECT id FROM bookings WHERE pay_status='pending' AND created_ms<?").all(cut).map(r => r.id);
  for (const id of ids) {
    db.prepare("UPDATE payments SET status='expired' WHERE booking_id=? AND status='pending'").run(id);
    releaseBooking(db, id, 'expired');
  }
  return ids.length;
}
