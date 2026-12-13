// Payments & revenue report for the owner panel (Stripe-style overview). Read-only, scoped to one business.
import { bad } from './errors.js';
import { localToUtcMs, utcMsToLocal } from './time.js';

export const PERIODS = [7, 30, 90];
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// Same revenue rule as the day view: not cancelled, not no-show, deposit not pending/failed/expired.
const REVENUE_SQL = `bk.status NOT IN ('cancelled','no_show') AND bk.pay_status NOT IN ('pending','failed','expired')`;

/**
 * days: 7 | 30 | 90. The current period ends today (business-local) and the previous period is
 * the same number of days right before it, so both series line up day by day.
 */
export function paymentsReport(db, user, days = 30, now = Date.now()) {
  days = Number(days);
  if (!PERIODS.includes(days)) throw bad('bad_period', 'days must be 7, 30 or 90');
  const b = db.prepare('SELECT id,timezone,deposit_percent FROM businesses WHERE id=?').get(user.businessId);
  const tz = b.timezone;
  const today = utcMsToLocal(now, tz).date;
  const first = addDays(today, -(days - 1)), prevFirst = addDays(first, -days);
  const ms = d => localToUtcMs(d, 0, tz);
  const from = ms(first), to = ms(addDays(today, 1)), prevFrom = ms(prevFirst);
  const dayOf = t => utcMsToLocal(t, tz).date;

  // Booked revenue per local day (by appointment time), current + previous period.
  const revRows = db.prepare(`SELECT bk.start_ms, s.price FROM bookings bk JOIN services s ON s.id=bk.service_id
      WHERE bk.business_id=? AND bk.start_ms>=? AND bk.start_ms<? AND ${REVENUE_SQL}`).all(b.id, prevFrom, to);
  const dates = Array.from({ length: days }, (_, i) => addDays(first, i));
  const cur = Object.fromEntries(dates.map(d => [d, 0])), prev = Object.fromEntries(dates.map(d => [addDays(d, -days), 0]));
  for (const r of revRows) { const d = dayOf(r.start_ms); if (d in cur) cur[d] += r.price; else if (d in prev) prev[d] += r.price; }
  const series = dates.map(d => ({ date: d, revenue: cur[d], previous: prev[addDays(d, -days)] }));
  const sum = (a, k) => a.reduce((t, x) => t + x[k], 0);

  // Deposits (online payments) created in the period, grouped by status.
  const pays = db.prepare(`SELECT p.id, p.amount_toman, p.status, p.ref_id, p.created_ms, p.paid_ms, bk.id booking_id, bk.start_ms,
      c.name customer, c.phone, s.name service
      FROM payments p JOIN bookings bk ON bk.id=p.booking_id JOIN customers c ON c.id=bk.customer_id JOIN services s ON s.id=bk.service_id
      WHERE bk.business_id=? AND p.created_ms>=? AND p.created_ms<? ORDER BY p.created_ms DESC`).all(b.id, from, to);
  const deposits = Object.fromEntries(['paid', 'pending', 'failed', 'expired'].map(st => {
    const rows = pays.filter(p => p.status === st);
    return [st, { count: rows.length, amount: sum(rows, 'amount_toman') }];
  }));
  const shape = p => ({ id: p.id, bookingId: p.booking_id, amount: p.amount_toman, status: p.status, refId: p.ref_id,
    createdMs: p.created_ms, paidMs: p.paid_ms, customer: p.customer, phone: p.phone, service: p.service });

  // Today vs yesterday: deposits actually collected (paid_ms), regardless of when they were requested.
  const paidBetween = (a, z) => db.prepare(`SELECT COALESCE(SUM(p.amount_toman),0) t FROM payments p JOIN bookings bk ON bk.id=p.booking_id
      WHERE bk.business_id=? AND p.status='paid' AND p.paid_ms>=? AND p.paid_ms<?`).get(b.id, a, z).t;
  const todayFrom = ms(today), yFrom = ms(addDays(today, -1));

  // Customers: top spenders in the period and first-time customers (first non-cancelled booking).
  const top = db.prepare(`SELECT c.id, c.name, c.phone, SUM(s.price) spend, COUNT(bk.id) visits
      FROM bookings bk JOIN services s ON s.id=bk.service_id JOIN customers c ON c.id=bk.customer_id
      WHERE bk.business_id=? AND bk.start_ms>=? AND bk.start_ms<? AND ${REVENUE_SQL}
      GROUP BY c.id ORDER BY spend DESC, visits DESC LIMIT 5`).all(b.id, from, to);
  const firsts = db.prepare(`SELECT MIN(bk.start_ms) f FROM bookings bk WHERE bk.business_id=? AND ${REVENUE_SQL} GROUP BY bk.customer_id`).all(b.id).map(r => r.f);
  const newCur = firsts.filter(f => f >= from && f < to).length, newPrev = firsts.filter(f => f >= prevFrom && f < from).length;

  return {
    days, from: first, to: today, depositPercent: b.deposit_percent,
    today: { collected: paidBetween(todayFrom, to), yesterday: paidBetween(yFrom, todayFrom) },
    revenue: { total: sum(series, 'revenue'), previous: sum(series, 'previous'), series },
    deposits,
    recent: pays.filter(p => p.status === 'paid').slice(0, 8).map(shape),
    problems: pays.filter(p => p.status === 'failed' || p.status === 'expired').slice(0, 8).map(shape),
    customers: { new: newCur, previous: newPrev, top },
  };
}
