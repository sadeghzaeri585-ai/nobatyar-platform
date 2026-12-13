// Customer reviews: one verified review per completed booking (identity = the booking's manage-link token),
// owner replies and reports, platform moderation, and a rating cache kept in the same transaction as every change.
import { createHash, randomBytes } from 'node:crypto';
import { tx } from './db.js';
import { AppError, bad, conflict, forbidden, notFound } from './errors.js';
import { faNorm, latinDigits } from './text.js';

const DAY = 86400000, HOUR = 3600000;
export const REVIEW_WINDOW_MS = 14 * DAY;   // decision 3
export const EDIT_WINDOW_MS = 48 * HOUR;    // decision 4
export const AUTO_COMPLETE_MS = 24 * HOUR;  // decision 1
export const AUTO_COMPLETE_LOOKBACK_MS = 7 * DAY; // older confirmed bookings are left alone (no mass change on first deploy)
export const REQUEST_DELAY_MS = 2 * HOUR;   // decision 11
export const MIN_FOR_AVERAGE = 3;           // decision 9
export const REPORT_REASONS = ['spam', 'offensive', 'fake', 'personal_info', 'conflict', 'other'];
const MAX_BODY = 1000, MAX_NOTE = 500, PAGE = 10, PER_PHONE_PER_DAY = 3, BURST = 5;

// ---------- small helpers ----------
const event = (db, reviewId, actor, action, detail, now) =>
  db.prepare('INSERT INTO review_events(review_id,actor,action,detail,created_ms) VALUES(?,?,?,?,?)').run(reviewId, actor, action, detail ?? null, now);
const len = s => [...s].length;

/** Badge value: the average is hidden until MIN_FOR_AVERAGE published reviews exist. */
export function ratingOf(count, sum) {
  return { count, average: count >= MIN_FOR_AVERAGE ? Math.round((sum / count) * 10) / 10 : null };
}
/** "مریم احمدی" -> "مریم ا." (decision 5). */
export function displayName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'مشتری';
  return parts.length > 1 ? `${parts[0]} ${[...parts.at(-1)][0]}.` : parts[0];
}
/** Reasons a text is held for review instead of being published at once (decision 6). */
export function contentFlags(text, blocklist = []) {
  if (!text) return [];
  const flags = [], t = latinDigits(text);
  if (/(https?:\/\/|www\.|t\.me\/|@[a-z0-9_]{4,}|\b[a-z0-9-]{2,}\.(ir|com|net|org|me|io|co|app|link|info|xyz)\b)/i.test(t)) flags.push('link');
  if (/(?:\+?98|0)9\d{9}|0\d{10}/.test(t.replace(/[\s\-().]/g, ''))) flags.push('phone');
  const n = faNorm(t);
  if (blocklist.some(w => w && n.includes(faNorm(w)))) flags.push('word');
  return flags;
}
function cleanInput(input) {
  const rating = input.rating;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('bad_review', 'rating must be a whole number from 1 to 5');
  if (input.body != null && typeof input.body !== 'string') throw bad('bad_review', 'body must be text');
  const body = String(input.body ?? '').replace(/\r\n?/g, '\n').trim();
  if (len(body) > MAX_BODY) throw bad('bad_review', `body must be at most ${MAX_BODY} characters`);
  return { rating, body: body || null };
}

// ---------- rating cache ----------
function bump(db, businessId, dCount, dSum) {
  if (dCount || dSum) db.prepare('UPDATE businesses SET rating_count=rating_count+?, rating_sum=rating_sum+? WHERE id=?').run(dCount, dSum, businessId);
}
/** Keeps the cache equal to SUM/COUNT over published reviews when a review moves from (status, rating) to (newStatus, newRating). */
function shift(db, rv, newStatus, newRating = rv.rating) {
  const was = rv.status === 'published' ? rv.rating : null, now = newStatus === 'published' ? newRating : null;
  bump(db, rv.business_id, (now !== null) - (was !== null), (now ?? 0) - (was ?? 0));
}
/** Rebuilds the cache from the reviews table; returns the ids of businesses whose cache was wrong. Run by tests and nightly. */
export function recomputeRatings(db) {
  const rows = db.prepare(`SELECT b.id, b.rating_count c, b.rating_sum s, COUNT(r.id) rc, COALESCE(SUM(r.rating),0) rs
    FROM businesses b LEFT JOIN reviews r ON r.business_id=b.id AND r.status='published' GROUP BY b.id`).all();
  const fixed = [];
  for (const r of rows) if (r.c !== r.rc || r.s !== r.rs) { db.prepare('UPDATE businesses SET rating_count=?, rating_sum=? WHERE id=?').run(r.rc, r.rs, r.id); fixed.push(r.id); }
  return fixed;
}
function distribution(db, businessId) {
  const d = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of db.prepare("SELECT rating, COUNT(*) n FROM reviews WHERE business_id=? AND status='published' GROUP BY rating").all(businessId)) d[r.rating] = r.n;
  return d;
}

// ---------- completion (decision 1) and the review request it schedules (decision 11) ----------
const isStaffPhone = (db, businessId, phone) => !!db.prepare('SELECT 1 FROM users WHERE business_id=? AND phone=?').get(businessId, phone);

/** Marks a booking completed and schedules the review-request message at max(end + 2 h, now). Call inside a transaction. */
export function markCompleted(db, booking, now) {
  db.prepare("UPDATE bookings SET status='completed', completed_ms=? WHERE id=?").run(now, booking.id);
  const phone = db.prepare('SELECT phone FROM customers WHERE id=?').get(booking.customer_id).phone;
  if (isStaffPhone(db, booking.business_id, phone)) return; // staff bookings can't be reviewed (decision 10)
  if (db.prepare("SELECT 1 FROM reminders WHERE booking_id=? AND kind='review'").get(booking.id)) return;
  db.prepare("INSERT INTO reminders(booking_id,kind,due_ms) VALUES(?,'review',?)").run(booking.id, Math.max(booking.end_ms + REQUEST_DELAY_MS, now));
}
/** Confirmed bookings that ended 24 h ago become completed unless the owner marked them otherwise. Returns how many changed. */
export function autoComplete(db, now) {
  return tx(db, () => {
    const due = db.prepare(`SELECT * FROM bookings WHERE status='confirmed' AND pay_status NOT IN ('pending','failed','expired')
      AND end_ms<=? AND end_ms>?`).all(now - AUTO_COMPLETE_MS, now - AUTO_COMPLETE_LOOKBACK_MS);
    for (const b of due) markCompleted(db, b, now);
    return due.length;
  });
}

// ---------- customer side (identity = booking token, decision 2) ----------
function bookingFor(db, id, token) {
  const b = db.prepare('SELECT bk.*, c.phone customer_phone, c.name customer_name FROM bookings bk JOIN customers c ON c.id=bk.customer_id WHERE bk.id=?').get(id);
  if (!b || typeof token !== 'string' || token !== b.token) throw forbidden('bad_token', 'Invalid booking token'); // same answer for unknown bookings
  return b;
}
function eligibility(db, b, now) {
  const review = db.prepare('SELECT * FROM reviews WHERE booking_id=?').get(b.id);
  const deadlineMs = b.status === 'completed' ? (b.completed_ms ?? b.end_ms) + REVIEW_WINDOW_MS : null;
  let reason = null;
  if (review) reason = 'already_reviewed';
  else if (b.status === 'cancelled' || b.status === 'no_show') reason = b.status;
  else if (b.status !== 'completed') reason = 'not_completed';
  else if (now > deadlineMs) reason = 'window_closed';
  else if (isStaffPhone(db, b.business_id, b.customer_phone)) reason = 'staff_booking';
  return { review, reason, deadlineMs };
}
const canEdit = (rv, now) => ['published', 'pending'].includes(rv.status) && !rv.edited_ms && !rv.reply_body && now - rv.created_ms <= EDIT_WINDOW_MS;
function ownView(rv, now) {
  if (rv.status === 'removed') return { id: rv.id, status: 'removed' };
  return {
    id: rv.id, rating: rv.rating, body: rv.body || '', status: rv.status, createdMs: rv.created_ms, edited: !!rv.edited_ms,
    canEdit: canEdit(rv, now), editDeadlineMs: rv.created_ms + EDIT_WINDOW_MS,
    reply: rv.reply_body ? { body: rv.reply_body, ms: rv.reply_ms } : null,
  };
}
export function reviewState(db, bookingId, token, now) {
  const b = bookingFor(db, bookingId, token);
  const { review, reason, deadlineMs } = eligibility(db, b, now);
  return { eligible: !reason, reason, deadlineMs, review: review ? ownView(review, now) : null };
}
const recentCount = (db, businessId, now, cond) =>
  db.prepare(`SELECT COUNT(*) n FROM reviews r WHERE r.business_id=? AND r.created_ms>? AND ${cond}`).get(businessId, now - DAY).n;

export function submitReview(db, bookingId, input, now, { blocklist = [] } = {}) {
  return tx(db, () => {
    const b = bookingFor(db, bookingId, input.token);
    const { reason } = eligibility(db, b, now);
    if (reason === 'already_reviewed') throw conflict('already_reviewed', 'This booking already has a review');
    if (reason) throw new AppError(403, 'not_eligible', 'This booking cannot be reviewed', { reason });
    const { rating, body } = cleanInput(input);
    const today = db.prepare('SELECT COUNT(*) n FROM reviews r JOIN customers c ON c.id=r.customer_id WHERE c.phone=? AND r.created_ms>?').get(b.customer_phone, now - DAY).n;
    if (today >= PER_PHONE_PER_DAY) throw new AppError(429, 'too_many_attempts', 'Too many reviews from this phone today');
    const source = b.created_by === 'owner' ? 'owner' : 'customer';
    const flags = contentFlags(body, blocklist);
    if (source === 'owner' && rating === 5 && recentCount(db, b.business_id, now, "r.source='owner' AND r.rating=5") >= BURST) flags.push('burst_owner');
    if (rating <= 2 && recentCount(db, b.business_id, now, 'r.rating<=2') >= BURST) flags.push('burst_low');
    const status = flags.length ? 'pending' : 'published';
    let id;
    try {
      id = Number(db.prepare(`INSERT INTO reviews(business_id,booking_id,customer_id,service_id,staff_id,rating,body,display_name,source,status,flags,created_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(b.business_id, b.id, b.customer_id, b.service_id, b.staff_id, rating, body, displayName(b.customer_name), source, status, flags.join(',') || null, now).lastInsertRowid);
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw conflict('already_reviewed', 'This booking already has a review');
      throw e;
    }
    bump(db, b.business_id, status === 'published' ? 1 : 0, status === 'published' ? rating : 0);
    event(db, id, 'customer', 'created', `rating=${rating}`, now);
    if (flags.length) event(db, id, 'system', 'held', flags.join(','), now);
    db.prepare("DELETE FROM reminders WHERE booking_id=? AND kind='review' AND sent_ms IS NULL").run(b.id); // no request needed any more
    return ownView(db.prepare('SELECT * FROM reviews WHERE id=?').get(id), now);
  });
}
export function editReview(db, bookingId, input, now, { blocklist = [] } = {}) {
  return tx(db, () => {
    const b = bookingFor(db, bookingId, input.token);
    const rv = db.prepare('SELECT * FROM reviews WHERE booking_id=?').get(b.id);
    if (!rv || rv.status === 'removed') throw notFound('review_not_found', 'This booking has no review');
    if (!canEdit(rv, now)) throw conflict('edit_window_closed', 'This review can no longer be edited');
    const { rating, body } = cleanInput(input);
    const flags = contentFlags(body, blocklist);
    const status = rv.status === 'pending' || flags.length ? 'pending' : 'published';
    const allFlags = [...new Set([...(rv.flags ? rv.flags.split(',') : []), ...flags])].join(',') || null;
    db.prepare('UPDATE reviews SET rating=?, body=?, status=?, flags=?, edited_ms=? WHERE id=?').run(rating, body, status, allFlags, now, rv.id);
    shift(db, rv, status, rating);
    event(db, rv.id, 'customer', 'edited', `rating=${rv.rating}->${rating}`, now);
    if (flags.length) event(db, rv.id, 'system', 'held', flags.join(','), now);
    return ownView(db.prepare('SELECT * FROM reviews WHERE id=?').get(rv.id), now);
  });
}
/** The customer withdraws their review: text is erased, the audit row stays. */
export function deleteOwnReview(db, bookingId, token, now) {
  return tx(db, () => {
    const b = bookingFor(db, bookingId, token);
    const rv = db.prepare('SELECT * FROM reviews WHERE booking_id=?').get(b.id);
    if (!rv || rv.status === 'removed') throw notFound('review_not_found', 'This booking has no review');
    shift(db, rv, 'removed');
    db.prepare("UPDATE reviews SET status='removed', body=NULL, reply_body=NULL WHERE id=?").run(rv.id);
    event(db, rv.id, 'customer', 'removed', 'withdrawn by customer', now);
    return { ok: true };
  });
}

// ---------- public read ----------
const SORTS = { recent: 'r.created_ms DESC, r.id DESC', high: 'r.rating DESC, r.created_ms DESC, r.id DESC', low: 'r.rating ASC, r.created_ms DESC, r.id DESC' };
const offsetOf = params => Math.min(Math.max(parseInt(params.get('cursor') || '0', 10) || 0, 0), 5000);

export function publicReviews(db, business, params) {
  const sort = SORTS[params.get('sort')] ? params.get('sort') : 'recent', offset = offsetOf(params);
  const rows = db.prepare(`SELECT r.*, s.name service FROM reviews r JOIN services s ON s.id=r.service_id
    WHERE r.business_id=? AND r.status='published' ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?`).all(business.id, PAGE + 1, offset);
  const b = db.prepare('SELECT rating_count, rating_sum FROM businesses WHERE id=?').get(business.id);
  const summary = { ...ratingOf(b.rating_count, b.rating_sum), distribution: b.rating_count >= MIN_FOR_AVERAGE ? distribution(db, business.id) : null };
  return {
    summary, sort, nextCursor: rows.length > PAGE ? String(offset + PAGE) : null,
    reviews: rows.slice(0, PAGE).map(r => ({
      id: r.id, rating: r.rating, body: r.body || '', displayName: r.display_name, service: r.service, createdMs: r.created_ms,
      edited: !!r.edited_ms, ownerBooked: r.source === 'owner', reply: r.reply_body ? { body: r.reply_body, ms: r.reply_ms } : null,
    })),
  };
}

// ---------- reports (owner and public) ----------
function cleanReport(input) {
  if (!REPORT_REASONS.includes(input.reason)) throw bad('bad_review', 'Unknown report reason');
  const note = String(input.note ?? '').trim();
  if (len(note) > MAX_NOTE) throw bad('bad_review', `note must be at most ${MAX_NOTE} characters`);
  return { reason: input.reason, note: note || null };
}
export const reporterKey = (salt, ip) => 'ip:' + createHash('sha256').update(salt + '|' + (ip || '')).digest('hex').slice(0, 32);
export const randomSalt = () => randomBytes(16).toString('hex');

export function reportReview(db, reviewId, input, { kind, key, actor, businessId = null }, now) {
  const { reason, note } = cleanReport(input);
  return tx(db, () => {
    const rv = db.prepare("SELECT * FROM reviews WHERE id=? AND status='published'" + (businessId ? ' AND business_id=?' : '')).get(...(businessId ? [reviewId, businessId] : [reviewId]));
    if (!rv) throw notFound('review_not_found', 'Review not found');
    const r = db.prepare('INSERT OR IGNORE INTO review_reports(review_id,reporter_kind,reporter_key,reason,note,created_ms) VALUES(?,?,?,?,?,?)').run(rv.id, kind, key, reason, note, now);
    if (r.changes) event(db, rv.id, actor, 'reported', reason, now); // a repeat report changes nothing (same 202)
    return { ok: true };
  });
}

// ---------- owner (decision 7: reply and report only) ----------
export function ownerReviews(db, user, params) {
  const filter = ['all', 'unreplied', 'low', 'held'].includes(params.get('filter')) ? params.get('filter') : 'all', offset = offsetOf(params);
  const cond = { all: '', unreplied: " AND r.status='published' AND r.reply_body IS NULL", low: ' AND r.rating<=2', held: " AND r.status IN ('pending','hidden')" }[filter];
  const rows = db.prepare(`SELECT r.*, s.name service, c.name customer, bk.start_ms,
      (SELECT COUNT(*) FROM review_reports rr WHERE rr.review_id=r.id AND rr.status='open') reports
    FROM reviews r JOIN services s ON s.id=r.service_id JOIN customers c ON c.id=r.customer_id JOIN bookings bk ON bk.id=r.booking_id
    WHERE r.business_id=? AND r.status!='removed'${cond} ORDER BY r.created_ms DESC, r.id DESC LIMIT ? OFFSET ?`).all(user.businessId, PAGE + 1, offset);
  const s = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(rating),0) total, SUM(reply_body IS NOT NULL) replied FROM reviews WHERE business_id=? AND status='published'`).get(user.businessId);
  const held = db.prepare("SELECT COUNT(*) n FROM reviews WHERE business_id=? AND status IN ('pending','hidden')").get(user.businessId).n;
  return {
    summary: { count: s.n, average: s.n ? Math.round((s.total / s.n) * 10) / 10 : null, shownAverage: ratingOf(s.n, s.total).average, repliedPct: s.n ? Math.round(((s.replied || 0) / s.n) * 100) : 0, held, distribution: distribution(db, user.businessId) },
    filter, nextCursor: rows.length > PAGE ? String(offset + PAGE) : null,
    reviews: rows.slice(0, PAGE).map(r => ({
      id: r.id, rating: r.rating, body: r.body || '', status: r.status, displayName: r.display_name, customer: r.customer, service: r.service,
      bookingStartMs: r.start_ms, createdMs: r.created_ms, edited: !!r.edited_ms, ownerBooked: r.source === 'owner', openReports: r.reports,
      reply: r.reply_body ? { body: r.reply_body, ms: r.reply_ms } : null,
    })),
  };
}
export function ownerReply(db, user, reviewId, input, now) {
  if (input.body != null && typeof input.body !== 'string') throw bad('bad_review', 'body must be text');
  const body = String(input.body ?? '').replace(/\r\n?/g, '\n').trim();
  if (len(body) > MAX_BODY) throw bad('bad_review', `reply must be at most ${MAX_BODY} characters`);
  return tx(db, () => {
    const rv = db.prepare('SELECT * FROM reviews WHERE id=? AND business_id=?').get(reviewId, user.businessId);
    if (!rv || rv.status === 'removed') throw notFound('review_not_found', 'Review not found');
    if (rv.status !== 'published') throw conflict('not_published', 'Only published reviews can be answered');
    db.prepare('UPDATE reviews SET reply_body=?, reply_user_id=?, reply_ms=? WHERE id=?').run(body || null, body ? user.id : null, body ? now : null, rv.id);
    event(db, rv.id, `owner:${user.id}`, body ? 'replied' : 'reply_removed', null, now);
    return { reply: body ? { body, ms: now } : null };
  });
}

// ---------- platform moderation (decision 8) ----------
const MOVES = { publish: ['pending', 'hidden'], restore: ['pending', 'hidden'], hide: ['published', 'pending'], remove: ['published', 'pending', 'hidden'], dismiss: null };
export function moderate(db, admin, reviewId, input, now) {
  const action = input.action;
  if (!(action in MOVES)) throw bad('bad_action', 'action must be publish, restore, hide, remove or dismiss');
  const note = String(input.note ?? '').trim();
  if (len(note) > MAX_NOTE) throw bad('bad_action', `note must be at most ${MAX_NOTE} characters`);
  return tx(db, () => {
    const rv = db.prepare('SELECT * FROM reviews WHERE id=?').get(reviewId);
    if (!rv) throw notFound('review_not_found', 'Review not found');
    const open = db.prepare("SELECT COUNT(*) n FROM review_reports WHERE review_id=? AND status='open'").get(rv.id).n;
    if (action === 'dismiss' ? !open : !MOVES[action].includes(rv.status)) throw conflict('bad_transition', `Cannot ${action} a ${rv.status} review`);
    if (action !== 'dismiss') {
      const status = { publish: 'published', restore: 'published', hide: 'hidden', remove: 'removed' }[action];
      shift(db, rv, status);
      db.prepare('UPDATE reviews SET status=? WHERE id=?').run(status, rv.id);
    }
    const outcome = action === 'hide' || action === 'remove' ? 'upheld' : 'dismissed';
    db.prepare("UPDATE review_reports SET status=?, resolved_ms=?, resolved_by=? WHERE review_id=? AND status='open'").run(outcome, now, admin.id, rv.id);
    event(db, rv.id, `admin:${admin.id}`, action, note || null, now);
    return { id: rv.id, status: db.prepare('SELECT status FROM reviews WHERE id=?').get(rv.id).status };
  });
}
/** Moderation queue: held reviews and reviews with open reports, oldest first. */
export function moderationQueue(db, params) {
  const offset = offsetOf(params);
  const rows = db.prepare(`SELECT r.*, b.name business, b.slug, s.name service FROM reviews r JOIN businesses b ON b.id=r.business_id JOIN services s ON s.id=r.service_id
    WHERE r.status='pending' OR EXISTS(SELECT 1 FROM review_reports rr WHERE rr.review_id=r.id AND rr.status='open')
    ORDER BY r.created_ms, r.id LIMIT ? OFFSET ?`).all(PAGE * 2 + 1, offset);
  const rep = db.prepare("SELECT reporter_kind kind, reason, note, created_ms createdMs FROM review_reports WHERE review_id=? AND status='open' ORDER BY id");
  return {
    nextCursor: rows.length > PAGE * 2 ? String(offset + PAGE * 2) : null,
    items: rows.slice(0, PAGE * 2).map(r => ({
      id: r.id, business: r.business, slug: r.slug, service: r.service, rating: r.rating, body: r.body || '', displayName: r.display_name,
      status: r.status, flags: r.flags ? r.flags.split(',') : [], createdMs: r.created_ms, ownerBooked: r.source === 'owner',
      reply: r.reply_body ? { body: r.reply_body, ms: r.reply_ms } : null, reports: rep.all(r.id),
    })),
  };
}
