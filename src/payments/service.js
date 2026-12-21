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
  const outcome = settleVerified(db, p, v.refId, now);
  if (outcome === 'again') return { result: 'paid', booking: getBooking(db, b.id), token, again: true };
  if (outcome === 'late') return { result: 'expired', booking: getBooking(db, b.id), token, refId: v.refId };
  return { result: 'paid', booking: getBooking(db, b.id), token, refId: v.refId };
}
/**
 * The gateway verified payment p (money captured). Two callers can get here for one payment (double click, reload, the
 * expiry check below): only the one that moves the row from 'pending' to 'paid' confirms the booking.
 * Returns 'paid' (this call confirmed it), 'again' (already paid) or 'late' (the hold had already been released).
 * A late payment is money taken for a slot that was given away: it is recorded as paid and a manual refund is opened
 * for the owner in the same transaction (N2), never only a log line.
 */
function settleVerified(db, p, refId, now) {
  return tx(db, () => {
    const r = db.prepare("UPDATE payments SET status='paid', ref_id=?, paid_ms=? WHERE id=? AND status='pending'").run(refId, now, p.id);
    if (r.changes === 1) { markPaid(db, p.booking_id, now); return 'paid'; }
    const cur = db.prepare('SELECT status FROM payments WHERE id=?').get(p.id).status;
    if (cur === 'paid') return 'again';
    db.prepare("UPDATE payments SET status='paid', ref_id=?, paid_ms=? WHERE id=? AND status IN('expired','failed')").run(refId, now, p.id);
    const b = db.prepare('SELECT business_id FROM bookings WHERE id=?').get(p.booking_id);
    db.prepare(`INSERT INTO refunds(business_id,booking_id,payment_id,amount_toman,status,reason,actor,created_ms)
      VALUES(?,?,?,?,'manual',?,'system:late_payment',?) ON CONFLICT(payment_id) DO NOTHING`)
      .run(b.business_id, p.booking_id, p.id, p.amount_toman, 'پرداخت پس از آزاد شدن نوبت تأیید شد؛ بیعانه باید برگردانده شود', now);
    console.error(`[payments] payment ${p.id} verified after it became '${cur}'; manual refund opened for booking ${p.booking_id}`);
    return 'late';
  });
}
/**
 * Before unpaid holds expire, ask the gateway whether each was paid after all: the customer may have paid and closed the
 * page before coming back (N3). Uses the same verify call as the callback, with the stored amount.
 * Paid -> confirmed (returned, so the caller sends the confirmation); refused -> released now; network trouble -> left for
 * the next run, and released anyway graceMin after the hold ended (verify is what captures the money).
 */
export async function reconcilePending(db, gateway, now, { ttlMin = 15, graceMin = 60 } = {}) {
  const cut = now - ttlMin * 60000;
  const rows = db.prepare(`SELECT p.* FROM payments p JOIN bookings bk ON bk.id=p.booking_id
    WHERE p.status='pending' AND bk.pay_status='pending' AND bk.created_ms<? ORDER BY p.id LIMIT 50`).all(cut);
  const confirmed = [];
  for (const p of rows) {
    let v;
    try { v = await gateway.verify({ amountRial: toRial(p.amount_toman), authority: p.authority, reconcile: true }); }
    catch { v = { ok: false, retry: true }; }
    if (v.ok) { if (settleVerified(db, p, v.refId, now) === 'paid') confirmed.push(getBooking(db, p.booking_id)); continue; }
    if (v.retry) continue;
    db.prepare("UPDATE payments SET status='expired' WHERE id=? AND status='pending'").run(p.id);
    releaseBooking(db, p.booking_id, 'expired');
  }
  expirePending(db, now, ttlMin + graceMin); // whatever the gateway could not answer for an hour
  return confirmed;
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
