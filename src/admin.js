// Business-owner API. Every query is scoped to the logged-in user's business_id (tenant isolation).
import { AppError, bad, conflict, forbidden, notFound } from './errors.js';
import { preferences } from './consents.js';
import { markCompleted } from './reviews.js';
import { tx } from './db.js';
import { utcMsToLocal, localToUtcMs, isDate } from './time.js';
import { createBooking, getBooking, publicView, CHANNELS } from './booking.js';
import { cleanProfile } from './profile.js';
import { syncLegacyCategory, categoryTree, primaryCategory } from './catalog.js';

const STATUSES = ['confirmed', 'cancelled', 'completed', 'no_show'];
const biz = (db, user) => db.prepare('SELECT * FROM businesses WHERE id=?').get(user.businessId);

export function adminBookings(db, user, date, now = Date.now()) {
  const b = biz(db, user);
  const d = date || utcMsToLocal(Date.now(), b.timezone).date;
  if (!isDate(d)) throw bad('bad_date', 'date must be YYYY-MM-DD');
  const from = localToUtcMs(d, 0, b.timezone), to = localToUtcMs(d, 24 * 60, b.timezone);
  const rows = db.prepare(`SELECT bk.id, bk.status, bk.pay_status, bk.channel, bk.start_ms, bk.end_ms, s.name service, s.price, st.name staff, c.name customer, c.phone,
        (SELECT rf.status FROM refunds rf WHERE rf.booking_id=bk.id ORDER BY rf.id DESC LIMIT 1) refund_status
      FROM bookings bk JOIN services s ON s.id=bk.service_id JOIN staff st ON st.id=bk.staff_id JOIN customers c ON c.id=bk.customer_id
      WHERE bk.business_id=? AND bk.start_ms>=? AND bk.start_ms<? AND bk.pay_status NOT IN ('failed','expired') ORDER BY bk.start_ms`).all(user.businessId, from, to);
  const active = rows.filter(r => r.status !== 'cancelled');
  const paidish = active.filter(r => r.pay_status !== 'pending'); // unpaid deposit holds don't count as revenue yet
  return {
    date: d,
    bookings: rows.map(r => ({ ...r, time: utcMsToLocal(r.start_ms, b.timezone).time })),
    // Times an assistant proposed and is keeping for a few minutes (MCP propose_booking). Not bookings; shown so the owner knows why they are busy.
    holds: db.prepare(`SELECT h.start_ms, h.expires_ms, s.name service, st.name staff FROM booking_holds h JOIN services s ON s.id=h.service_id JOIN staff st ON st.id=h.staff_id
        WHERE h.business_id=? AND h.used_ms IS NULL AND h.expires_ms>? AND h.start_ms>=? AND h.start_ms<? ORDER BY h.start_ms`).all(user.businessId, now, from, to)
      .map(r => ({ time: utcMsToLocal(r.start_ms, b.timezone).time, until: utcMsToLocal(r.expires_ms, b.timezone).time, untilMs: r.expires_ms, service: r.service, staff: r.staff })),
    stats: { total: active.length, cancelled: rows.length - active.length, revenue: paidish.filter(r => r.status !== 'no_show').reduce((a, r) => a + r.price, 0) },
  };
}
export function adminSetStatus(db, user, id, status, now = Date.now()) {
  if (!STATUSES.includes(status)) throw bad('bad_status', 'Unknown status');
  return tx(db, () => {
    const cur = db.prepare('SELECT * FROM bookings WHERE id=? AND business_id=?').get(id, user.businessId);
    if (!cur) throw notFound('booking_not_found', 'Booking not found');
    // Once reviewed, the status is frozen: otherwise marking "no_show" would be a way to bury an unwelcome review.
    if (cur.status !== status && db.prepare('SELECT 1 FROM reviews WHERE booking_id=?').get(id)) throw conflict('has_review', 'This booking has a customer review; its status can no longer change');
    db.prepare('UPDATE bookings SET status=? WHERE id=?').run(status, id);
    if (status !== 'confirmed') db.prepare('DELETE FROM reminders WHERE booking_id=? AND sent_ms IS NULL').run(id);
    if (status === 'completed' && cur.status !== 'completed') markCompleted(db, cur, now);
    if (status !== 'completed') db.prepare('UPDATE bookings SET completed_ms=NULL WHERE id=?').run(id);
    return publicView(getBooking(db, id));
  });
}
/** Owner-created booking (phone call / walk-in): no minimum-notice restriction, still conflict-safe. Reviews from it carry a label. */
export function adminCreateBooking(db, user, input, now = Date.now()) {
  const b = biz(db, user);
  const channel = input.channel && CHANNELS.includes(input.channel) ? input.channel : 'phone';
  return createBooking(db, b.slug, { ...input, channel }, now, { skipNotice: true, createdBy: 'owner' });
}
export const adminServices = (db, user) => db.prepare('SELECT id,name,duration_min,price,active,catalog_service_id AS catalogServiceId FROM services WHERE business_id=? ORDER BY id').all(user.businessId);
/** catalogServiceId: undefined = leave as is; null/''/0 = no link; otherwise an active catalog service in an active category. */
function catalogLink(db, v) {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 0) return null;
  const n = Number(v);
  const ok = Number.isInteger(n) && db.prepare(`SELECT 1 FROM catalog_services s JOIN categories c ON c.id=s.category_id LEFT JOIN categories p ON p.id=c.parent_id
    WHERE s.id=? AND s.active=1 AND c.active=1 AND (p.id IS NULL OR p.active=1)`).get(n);
  if (!ok) throw bad('bad_service', 'Unknown catalog service');
  return n;
}
export function adminSaveService(db, user, id, input) {
  const name = String(input.name || '').trim(), dur = Number(input.duration_min), price = Number(input.price);
  if (name.length < 2 || !Number.isInteger(dur) || dur < 5 || dur > 600 || !Number.isInteger(price) || price < 0) throw bad('bad_service', 'Invalid service fields');
  const active = input.active === false || input.active === 0 ? 0 : 1;
  const link = catalogLink(db, input.catalogServiceId);
  if (id) {
    return tx(db, () => {
      const r = db.prepare('UPDATE services SET name=?,duration_min=?,price=?,active=? WHERE id=? AND business_id=?').run(name, dur, price, active, id, user.businessId);
      if (!r.changes) throw notFound('service_not_found', 'Service not found');
      if (link !== undefined) db.prepare('UPDATE services SET catalog_service_id=? WHERE id=? AND business_id=?').run(link, id, user.businessId);
      return { id };
    });
  }
  return { id: Number(db.prepare('INSERT INTO services(business_id,name,duration_min,price,active,catalog_service_id) VALUES(?,?,?,?,?,?)').run(user.businessId, name, dur, price, active, link ?? null).lastInsertRowid) };
}

// ---- Marketplace categories of the business (phase 3): one primary subcategory plus a few extra ones ----
export const MAX_EXTRA_CATEGORIES = 4;
/** The category tree, this business's choice, and the active catalog services (for linking its own services). */
export function adminCategories(db, user) {
  const b = biz(db, user);
  const rows = db.prepare(`SELECT c.slug, bc.is_primary FROM business_categories bc JOIN categories c ON c.id=bc.category_id
    WHERE bc.business_id=? ORDER BY bc.is_primary DESC, c.parent_id, c.sort_order`).all(user.businessId);
  return {
    tree: categoryTree(db, 'fa').categories,
    primary: rows.find(r => r.is_primary)?.slug ?? primaryCategory(db, b.id, b.category)?.slug ?? null, // old code shown until the first save
    extra: rows.filter(r => !r.is_primary).map(r => r.slug),
    maxExtra: MAX_EXTRA_CATEGORIES,
    services: db.prepare(`SELECT s.id, s.name_fa name, c.slug category FROM catalog_services s JOIN categories c ON c.id=s.category_id
      WHERE s.active=1 AND c.active=1 ORDER BY s.category_id, s.sort_order, s.id`).all(),
  };
}
/** Replaces the business's categories. Only active subcategories (not main categories); the old category code follows the primary one. */
export function adminSaveCategories(db, user, input) {
  const primary = String(input.primary ?? '').trim();
  if (input.extra !== undefined && !Array.isArray(input.extra)) throw bad('bad_categories', 'extra must be a list');
  const extra = [...new Set((input.extra || []).map(x => String(x).trim()))].filter(x => x && x !== primary);
  if (extra.length > MAX_EXTRA_CATEGORIES) throw bad('bad_categories', `At most ${MAX_EXTRA_CATEGORIES} extra categories`);
  if (!primary && extra.length) throw bad('bad_categories', 'Choose a primary category first');
  const find = slug => db.prepare(`SELECT c.id, c.slug, c.legacy_code FROM categories c JOIN categories p ON p.id=c.parent_id
    WHERE c.slug=? AND c.active=1 AND p.active=1`).get(slug) ?? (() => { throw new AppError(400, 'bad_categories', 'Unknown category', { category: slug }); })();
  const p = primary ? find(primary) : null, xs = extra.map(find);
  tx(db, () => {
    db.prepare('DELETE FROM business_categories WHERE business_id=?').run(user.businessId);
    const ins = db.prepare('INSERT INTO business_categories(business_id, category_id, is_primary) VALUES(?,?,?)');
    if (p) ins.run(user.businessId, p.id, 1);
    for (const x of xs) ins.run(user.businessId, x.id, 0);
    db.prepare('UPDATE businesses SET category=? WHERE id=?').run(p?.legacy_code ?? null, user.businessId); // transition: old code stays in step
  });
  return { primary: p?.slug ?? null, extra: xs.map(x => x.slug), category: p?.legacy_code ?? null };
}
export function adminStaff(db, user) {
  return db.prepare('SELECT id,name,active FROM staff WHERE business_id=? ORDER BY id').all(user.businessId).map(st => ({
    ...st,
    serviceIds: db.prepare('SELECT service_id FROM staff_services WHERE staff_id=? ORDER BY service_id').all(st.id).map(r => r.service_id),
    hours: db.prepare('SELECT weekday,start_min,end_min FROM working_hours WHERE staff_id=? ORDER BY weekday,start_min').all(st.id),
  }));
}
/** Creates (id=0) or updates a staff member: name, active flag, services they perform, weekly hours (replaced as a whole). */
export function adminSaveStaff(db, user, id, input) {
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 60) throw bad('bad_staff', 'Name must be 2-60 characters');
  const svcIds = [...new Set((input.serviceIds || []).map(Number))];
  const owned = db.prepare('SELECT id FROM services WHERE business_id=?').all(user.businessId).map(r => r.id);
  if (svcIds.some(x => !owned.includes(x))) throw bad('bad_staff', 'Unknown service');
  const hours = input.hours || [];
  for (const h of hours) {
    if (!Number.isInteger(h.weekday) || h.weekday < 0 || h.weekday > 6 || !Number.isInteger(h.start_min) || !Number.isInteger(h.end_min) || h.start_min < 0 || h.end_min > 1440 || h.end_min <= h.start_min) throw bad('bad_hours', 'Invalid working hours');
  }
  for (const d of [0, 1, 2, 3, 4, 5, 6]) {
    const day = hours.filter(h => h.weekday === d).sort((x, y) => x.start_min - y.start_min);
    for (let i = 1; i < day.length; i++) if (day[i].start_min < day[i - 1].end_min) throw bad('bad_hours', 'Working hours overlap');
  }
  const active = input.active === false || input.active === 0 ? 0 : 1;
  return tx(db, () => {
    let sid = id;
    if (sid) {
      const r = db.prepare('UPDATE staff SET name=?,active=? WHERE id=? AND business_id=?').run(name, active, sid, user.businessId);
      if (!r.changes) throw notFound('staff_not_found', 'Staff member not found');
      db.prepare('DELETE FROM staff_services WHERE staff_id=?').run(sid);
      db.prepare('DELETE FROM working_hours WHERE staff_id=?').run(sid);
    } else sid = Number(db.prepare('INSERT INTO staff(business_id,name,active) VALUES(?,?,?)').run(user.businessId, name, active).lastInsertRowid);
    for (const x of svcIds) db.prepare('INSERT INTO staff_services VALUES(?,?)').run(sid, x);
    for (const h of hours) db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(sid, h.weekday, h.start_min, h.end_min);
    return { id: sid };
  });
}
// Each customer comes with their message choices (N10): the owner sees who stopped reminders and who allowed offers.
export const adminCustomers = (db, user) => db.prepare(`SELECT c.id,c.name,c.phone,COUNT(bk.id) visits,MAX(bk.start_ms) last_ms FROM customers c
  LEFT JOIN bookings bk ON bk.customer_id=c.id AND bk.status IN('confirmed','completed') WHERE c.business_id=? GROUP BY c.id ORDER BY last_ms DESC LIMIT 200`)
  .all(user.businessId).map(c => ({ ...c, messages: preferences(db, user.businessId, c.id) }));
export function requireOwner(user) { if (user.role !== 'owner') throw forbidden('owner_only', 'Owner access required'); }

/** Saves whichever settings are present: depositPercent and/or public profile fields (about, address, city, phone). */
export function adminSaveSettings(db, user, input) {
  const out = {};
  if (input.depositPercent !== undefined) {
    const pct = Number(input.depositPercent);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw bad('bad_settings', 'depositPercent must be a whole number from 0 to 100');
    out.depositPercent = pct;
  }
  const prof = cleanProfile(input);
  if (!('depositPercent' in out) && !Object.keys(prof).length) throw bad('bad_settings', 'Nothing to save');
  tx(db, () => {
    if ('depositPercent' in out) db.prepare('UPDATE businesses SET deposit_percent=? WHERE id=?').run(out.depositPercent, user.businessId);
    for (const [k, v] of Object.entries(prof)) db.prepare(`UPDATE businesses SET ${k}=? WHERE id=?`).run(v, user.businessId); // k comes from a fixed allowlist
    if ('category' in prof) syncLegacyCategory(db, user.businessId, prof.category); // transition: old code and new taxonomy stay in step
    const b = db.prepare('SELECT listed, lat FROM businesses WHERE id=?').get(user.businessId);
    if (b.listed && b.lat == null) throw bad('bad_profile', 'Set a location on the map before listing the business'); // rolls back
    if (b.listed && db.prepare('SELECT status FROM businesses WHERE id=?').get(user.businessId).status === 'draft') throw bad('publish_first', 'Publish the storefront before listing it in search');
  });
  return { ...out, ...prof };
}
