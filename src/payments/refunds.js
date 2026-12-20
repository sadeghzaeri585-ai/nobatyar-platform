// Deposit refunds (بازپرداخت بیعانه). Only the business owner starts one, only for a cancelled booking, and only for the
// whole deposit. One refund per payment (UNIQUE payment_id), so a double click or a retry cannot refund twice.
// A gateway with refund() returns the money itself ('done'). Without it (Zarinpal today: its refund API needs a separate
// access token and has not been tested) the refund is recorded as 'manual': the owner refunds in the gateway panel
// and then marks it done here.
import { AppError, notFound } from '../errors.js';
import { toRial } from './service.js';

const view = r => r && ({ id: r.id, bookingId: r.booking_id, paymentId: r.payment_id, amountToman: r.amount_toman, status: r.status,
  gatewayRef: r.gateway_ref, reason: r.reason, createdMs: r.created_ms, doneMs: r.done_ms });

/** Refund the paid deposit of a cancelled booking. `actor` is recorded (e.g. 'owner:12' or 'approval:5'). */
export async function refundDeposit(db, gateway, { businessId, bookingId, reason = '', actor, now }) {
  const b = db.prepare('SELECT * FROM bookings WHERE id=? AND business_id=?').get(Number(bookingId), businessId);
  if (!b) throw notFound('booking_not_found', 'Booking not found');
  if (b.status !== 'cancelled') throw new AppError(409, 'booking_not_cancelled', 'Cancel the booking before refunding its deposit');
  const p = db.prepare("SELECT * FROM payments WHERE booking_id=? AND status='paid' ORDER BY id DESC LIMIT 1").get(b.id);
  if (!p) throw new AppError(409, 'not_refundable', 'This booking has no paid deposit');
  const text = String(reason || '').trim().slice(0, 300);
  let id;
  try {
    // Claim the payment first (synchronously): a second request for the same payment fails on UNIQUE(payment_id).
    id = db.prepare("INSERT INTO refunds(business_id,booking_id,payment_id,amount_toman,status,reason,actor,created_ms) VALUES(?,?,?,?,'pending',?,?,?)")
      .run(businessId, b.id, p.id, p.amount_toman, text, String(actor || ''), now).lastInsertRowid;
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) throw new AppError(409, 'refund_exists', 'This deposit was already refunded or a refund is in progress');
    throw e;
  }
  if (!gateway || typeof gateway.refund !== 'function' || gateway.name !== p.gateway) {
    db.prepare("UPDATE refunds SET status='manual' WHERE id=?").run(id);
    return view(db.prepare('SELECT * FROM refunds WHERE id=?').get(id));
  }
  let r;
  try { r = await gateway.refund({ authority: p.authority, refId: p.ref_id, amountRial: toRial(p.amount_toman), description: `بازپرداخت بیعانه نوبت ${b.id}` }); }
  catch (e) {
    // Unknown outcome (network error, timeout): the money may have moved. Never free the claim for a second try;
    // record it as manual so the owner checks the gateway panel and marks it done.
    db.prepare("UPDATE refunds SET status='manual', reason=? WHERE id=?").run((text ? text + ' — ' : '') + 'نتیجهٔ درگاه نامعلوم؛ در پنل درگاه بررسی شود', id);
    return view(db.prepare('SELECT * FROM refunds WHERE id=?').get(id));
  }
  if (!r?.ok) { // an explicit refusal: nothing moved
    db.prepare('DELETE FROM refunds WHERE id=?').run(id); // the owner may try again
    throw new AppError(502, 'refund_failed', r?.error || 'The gateway did not accept the refund');
  }
  db.prepare("UPDATE refunds SET status='done', gateway_ref=?, done_ms=? WHERE id=?").run(String(r.refId || ''), now, id);
  return view(db.prepare('SELECT * FROM refunds WHERE id=?').get(id));
}

/** The owner refunded a 'manual' refund in the gateway panel and confirms it here. */
export function markRefundDone(db, { businessId, refundId, gatewayRef = '', now }) {
  const r = db.prepare('SELECT * FROM refunds WHERE id=? AND business_id=?').get(Number(refundId), businessId);
  if (!r) throw notFound('refund_not_found', 'Refund not found');
  if (r.status !== 'manual') throw new AppError(409, 'bad_transition', 'Only a manual refund can be marked done');
  db.prepare("UPDATE refunds SET status='done', gateway_ref=?, done_ms=? WHERE id=?").run(String(gatewayRef).slice(0, 100), now, r.id);
  return view(db.prepare('SELECT * FROM refunds WHERE id=?').get(r.id));
}

export function listRefunds(db, businessId) {
  return db.prepare('SELECT * FROM refunds WHERE business_id=? ORDER BY id DESC LIMIT 200').all(businessId).map(view);
}
