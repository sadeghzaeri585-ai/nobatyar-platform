import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { normalizePhone } from '../src/phone.js';
import { adminSetStatus } from '../src/admin.js';
import { createPlatformAdmin } from '../src/platform.js';
import { discover } from '../src/discover.js';
import * as R from '../src/reviews.js';

const HOUR = 3600000, DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-02T10:00:00Z');
const OWNER_PHONE = '09121234567';

let seq = 0;
function world() {
  const db = openDb(); const bid = seedSalon(db); const ownerId = seedOwner(db, bid, OWNER_PHONE, 'pass-12345');
  return { db, bid, owner: { id: ownerId, businessId: bid, role: 'owner' } };
}
/** Inserts a booking directly (past appointments can't go through createBooking). */
function booking(db, bid, { status = 'completed', endMs = NOW - 3 * HOUR, completedMs = endMs + HOUR, phone, name = 'مریم احمدی', createdBy = 'customer', pay = 'none' } = {}) {
  seq++; phone ??= '+98912' + String(5000000 + seq);
  db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?) ON CONFLICT(business_id,phone) DO UPDATE SET name=excluded.name').run(bid, phone, name);
  const cid = db.prepare('SELECT id FROM customers WHERE business_id=? AND phone=?').get(bid, phone).id;
  const svc = db.prepare('SELECT id FROM services WHERE business_id=? ORDER BY id').get(bid).id;
  const st = db.prepare('SELECT id FROM staff WHERE business_id=? ORDER BY id').get(bid).id;
  const token = 'tok' + seq;
  const id = Number(db.prepare(`INSERT INTO bookings(business_id,staff_id,service_id,customer_id,start_ms,end_ms,status,channel,token,created_ms,completed_ms,created_by,pay_status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(bid, st, svc, cid, endMs - HOUR, endMs, status, 'web', token, endMs - 2 * DAY, status === 'completed' ? completedMs : null, createdBy, pay).lastInsertRowid);
  return { id, token };
}
const rating = (db, bid) => ({ ...db.prepare('SELECT rating_count c, rating_sum s FROM businesses WHERE id=?').get(bid) });
const code = c => e => e.code === c;

test('eligibility: only a completed booking, inside 14 days, with its own token, not a staff phone', () => {
  const { db, bid } = world();
  const ok = booking(db, bid);
  assert.deepEqual(R.reviewState(db, ok.id, ok.token, NOW), { eligible: true, reason: null, deadlineMs: NOW - 2 * HOUR + 14 * DAY, review: null });
  const cases = [
    [{ status: 'confirmed' }, 'not_completed'], [{ status: 'cancelled' }, 'cancelled'], [{ status: 'no_show' }, 'no_show'],
    [{ endMs: NOW - 16 * DAY }, 'window_closed'], [{ phone: normalizePhone(OWNER_PHONE) }, 'staff_booking'],
  ];
  for (const [o, reason] of cases) {
    const b = booking(db, bid, o);
    assert.equal(R.reviewState(db, b.id, b.token, NOW).reason, reason, JSON.stringify(o));
    assert.throws(() => R.submitReview(db, b.id, { token: b.token, rating: 5 }, NOW), e => e.code === 'not_eligible' && e.details.reason === reason);
  }
  const legacy = booking(db, bid, { completedMs: null, endMs: NOW - 13 * DAY }); // completed before completed_ms existed: window counts from the end
  assert.equal(R.reviewState(db, legacy.id, legacy.token, NOW).eligible, true);
  assert.throws(() => R.reviewState(db, ok.id, 'wrong', NOW), code('bad_token'));
  assert.throws(() => R.reviewState(db, 99999, ok.token, NOW), code('bad_token')); // unknown booking looks the same
});

test('submit: one per booking, validation, display name, held content, XSS stored as text', () => {
  const { db, bid } = world();
  const b = booking(db, bid);
  const rv = R.submitReview(db, b.id, { token: b.token, rating: 4, body: '  عالی بود <script>alert(1)</script>  ' }, NOW);
  assert.equal(rv.status, 'published'); assert.equal(rv.body, 'عالی بود <script>alert(1)</script>');
  assert.deepEqual(rating(db, bid), { c: 1, s: 4 });
  assert.throws(() => R.submitReview(db, b.id, { token: b.token, rating: 5 }, NOW), code('already_reviewed'));
  const pub = R.publicReviews(db, { id: bid }, new URLSearchParams());
  assert.equal(pub.reviews[0].displayName, 'مریم ا.'); assert.equal(pub.reviews[0].body, 'عالی بود <script>alert(1)</script>');
  assert.equal(pub.summary.average, null); assert.equal(pub.summary.distribution, null); // below the threshold of 3
  for (const bad of [0, 6, 2.5, '5', null]) {
    const x = booking(db, bid);
    assert.throws(() => R.submitReview(db, x.id, { token: x.token, rating: bad }, NOW), code('bad_review'), String(bad));
  }
  const long = booking(db, bid);
  assert.throws(() => R.submitReview(db, long.id, { token: long.token, rating: 3, body: 'ا'.repeat(1001) }, NOW), code('bad_review'));
  assert.equal(R.submitReview(db, long.id, { token: long.token, rating: 3, body: 'ا'.repeat(1000) }, NOW).status, 'published');
  for (const body of ['شماره‌ام ۰۹۱۲ ۳۴۵ ۶۷۸۹ است', 'سایت ما www.example.ir', 'کانال t.me/foo']) {
    const x = booking(db, bid, { name: 'سارا' });
    const held = R.submitReview(db, x.id, { token: x.token, rating: 1, body }, NOW);
    assert.equal(held.status, 'pending', body);
  }
  assert.deepEqual(rating(db, bid), { c: 2, s: 7 }); // held reviews don't count
  assert.equal(R.displayName('سارا'), 'سارا'); assert.equal(R.displayName(''), 'مشتری');
  const w = booking(db, bid);
  assert.equal(R.submitReview(db, w.id, { token: w.token, rating: 2, body: 'کلمهٔ بد' }, NOW, { blocklist: ['بد'] }).status, 'pending');
});

test('edit: once, within 48 h, never after an owner reply; customer can withdraw', () => {
  const { db, bid, owner } = world();
  const a = booking(db, bid), b = booking(db, bid), c = booking(db, bid);
  R.submitReview(db, a.id, { token: a.token, rating: 2 }, NOW);
  const e = R.editReview(db, a.id, { token: a.token, rating: 5, body: 'بعداً درست شد' }, NOW + HOUR);
  assert.equal(e.edited, true); assert.equal(e.canEdit, false);
  assert.deepEqual(rating(db, bid), { c: 1, s: 5 });
  assert.throws(() => R.editReview(db, a.id, { token: a.token, rating: 1 }, NOW + 2 * HOUR), code('edit_window_closed'));
  R.submitReview(db, b.id, { token: b.token, rating: 3 }, NOW);
  assert.throws(() => R.editReview(db, b.id, { token: b.token, rating: 4 }, NOW + 49 * HOUR), code('edit_window_closed'));
  const cr = R.submitReview(db, c.id, { token: c.token, rating: 1 }, NOW);
  R.ownerReply(db, owner, cr.id, { body: 'متأسفیم؛ تماس می‌گیریم.' }, NOW);
  assert.throws(() => R.editReview(db, c.id, { token: c.token, rating: 4 }, NOW + HOUR), code('edit_window_closed'));
  R.deleteOwnReview(db, c.id, c.token, NOW + HOUR);
  assert.deepEqual(rating(db, bid), { c: 2, s: 8 });
  const gone = db.prepare('SELECT status, body, reply_body FROM reviews WHERE id=?').get(cr.id);
  assert.deepEqual({ ...gone }, { status: 'removed', body: null, reply_body: null });
  assert.equal(R.reviewState(db, c.id, c.token, NOW).review.status, 'removed');
  assert.throws(() => R.submitReview(db, c.id, { token: c.token, rating: 5 }, NOW), code('already_reviewed'));
});

test('abuse limits: 3 reviews per phone per day; bursts of 5-star owner bookings and of low ratings are held', () => {
  const { db, bid } = world();
  const phone = '+989120000777';
  for (let i = 0; i < 3; i++) { const x = booking(db, bid, { phone }); R.submitReview(db, x.id, { token: x.token, rating: 4 }, NOW); }
  const fourth = booking(db, bid, { phone });
  assert.throws(() => R.submitReview(db, fourth.id, { token: fourth.token, rating: 4 }, NOW), code('too_many_attempts'));
  const statuses = [];
  for (let i = 0; i < 6; i++) { const x = booking(db, bid, { createdBy: 'owner' }); statuses.push(R.submitReview(db, x.id, { token: x.token, rating: 5 }, NOW).status); }
  assert.deepEqual(statuses, ['published', 'published', 'published', 'published', 'published', 'pending']);
  const low = [];
  for (let i = 0; i < 6; i++) { const x = booking(db, bid); low.push(R.submitReview(db, x.id, { token: x.token, rating: 1 }, NOW).status); }
  assert.equal(low.at(-1), 'pending'); assert.equal(low.filter(s => s === 'published').length, 5);
  assert.equal(R.publicReviews(db, { id: bid }, new URLSearchParams()).reviews.filter(r => r.ownerBooked).length, 5); // labelled
});

test('aggregation property: 200 random operations never let the cache drift from the reviews table', () => {
  const { db, bid, owner } = world();
  const other = db.prepare("INSERT INTO businesses(slug,name) VALUES('b2','دوم')").run().lastInsertRowid;
  const st2 = db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(other, 'x').lastInsertRowid;
  db.prepare('INSERT INTO services(business_id,name,duration_min,price) VALUES(?,?,?,?)').run(other, 's', 30, 1);
  void st2;
  let s = 42; const rnd = n => (s = (s * 16807) % 2147483647) % n;
  const made = [], admin = { id: 1 };
  for (let i = 0; i < 200; i++) {
    const op = rnd(6), t = NOW + i * 60000;
    try {
      if (op === 0 || !made.length) {
        const biz = rnd(2) ? bid : Number(other), x = booking(db, biz, { name: 'م ' + i });
        const r = R.submitReview(db, x.id, { token: x.token, rating: 1 + rnd(5), body: rnd(4) ? 'خوب' : 'www.spam.ir' }, t);
        made.push({ ...x, rid: r.id, biz });
      } else {
        const m = made[rnd(made.length)];
        if (op === 1) R.editReview(db, m.id, { token: m.token, rating: 1 + rnd(5) }, t);
        if (op === 2) R.moderate(db, admin, m.rid, { action: ['hide', 'publish', 'remove', 'restore'][rnd(4)] }, t);
        if (op === 3) R.deleteOwnReview(db, m.id, m.token, t);
        if (op === 4 && m.biz === bid) R.ownerReply(db, owner, m.rid, { body: rnd(2) ? 'ممنون' : '' }, t);
        if (op === 5) R.reportReview(db, m.rid, { reason: 'spam' }, { kind: 'public', key: 'ip:' + rnd(3), actor: 'public' }, t);
      }
    } catch (e) { if (!e.code) throw e; } // expected business-rule refusals
    assert.deepEqual(R.recomputeRatings(db), [], `drift after op ${i}`);
  }
  assert.ok(made.length > 20);
});

test('owner: tenant-scoped list, reply (empty removes), report; cannot hide; status frozen once reviewed', () => {
  const { db, bid, owner } = world();
  const other = { id: 999, businessId: Number(db.prepare("INSERT INTO businesses(slug,name) VALUES('zz','دیگری')").run().lastInsertRowid), role: 'owner' };
  const x = booking(db, bid);
  const rv = R.submitReview(db, x.id, { token: x.token, rating: 2, body: 'دیر شروع شد' }, NOW);
  assert.equal(R.ownerReviews(db, other, new URLSearchParams()).reviews.length, 0);
  assert.throws(() => R.ownerReply(db, other, rv.id, { body: 'x' }, NOW), code('review_not_found'));
  assert.throws(() => R.reportReview(db, rv.id, { reason: 'fake' }, { kind: 'owner', key: 'owner:999', actor: 'owner:999', businessId: other.businessId }, NOW), code('review_not_found'));
  assert.deepEqual(R.ownerReply(db, owner, rv.id, { body: 'عذرخواهی می‌کنیم' }, NOW).reply, { body: 'عذرخواهی می‌کنیم', ms: NOW });
  assert.equal(R.ownerReviews(db, owner, new URLSearchParams('filter=unreplied')).reviews.length, 0);
  assert.equal(R.ownerReply(db, owner, rv.id, { body: '  ' }, NOW).reply, null);
  assert.equal(R.ownerReviews(db, owner, new URLSearchParams('filter=unreplied')).reviews.length, 1);
  const list = R.ownerReviews(db, owner, new URLSearchParams());
  assert.equal(list.summary.count, 1); assert.equal(list.summary.average, 2); assert.equal(list.summary.shownAverage, null);
  assert.equal(list.reviews[0].customer, 'مریم احمدی');
  R.reportReview(db, rv.id, { reason: 'fake', note: 'این خانم مشتری ما نبود' }, { kind: 'owner', key: `owner:${owner.id}`, actor: `owner:${owner.id}`, businessId: bid }, NOW);
  R.reportReview(db, rv.id, { reason: 'fake' }, { kind: 'owner', key: `owner:${owner.id}`, actor: `owner:${owner.id}`, businessId: bid }, NOW); // repeat: no new row
  assert.equal(db.prepare('SELECT COUNT(*) n FROM review_reports').get().n, 1);
  assert.equal(db.prepare("SELECT status FROM reviews WHERE id=?").get(rv.id).status, 'published'); // a report never hides by itself
  assert.throws(() => R.reportReview(db, rv.id, { reason: 'boring' }, { kind: 'public', key: 'ip:1', actor: 'public' }, NOW), code('bad_review'));
  assert.throws(() => adminSetStatus(db, owner, x.id, 'no_show', NOW), code('has_review'));
  assert.equal(adminSetStatus(db, owner, x.id, 'completed', NOW).status, 'completed'); // same status is fine
});

test('platform moderation: transitions, report resolution, audit log', () => {
  const { db, bid } = world();
  const admin = { id: createPlatformAdmin(db, { phone: '09350000000', name: 'ناظر', password: 'long-admin-pass' }) };
  const x = booking(db, bid), y = booking(db, bid);
  const a = R.submitReview(db, x.id, { token: x.token, rating: 5 }, NOW);
  const held = R.submitReview(db, y.id, { token: y.token, rating: 3, body: 'به 09121112233 زنگ بزنید' }, NOW);
  R.reportReview(db, a.id, { reason: 'spam' }, { kind: 'public', key: 'ip:a', actor: 'public' }, NOW);
  const q = R.moderationQueue(db, new URLSearchParams());
  assert.deepEqual(q.items.map(i => i.id).sort(), [a.id, held.id].sort());
  assert.deepEqual(q.items.find(i => i.id === held.id).flags, ['phone']);
  assert.throws(() => R.moderate(db, admin, held.id, { action: 'dismiss' }, NOW), code('bad_transition')); // nothing reported
  assert.throws(() => R.moderate(db, admin, a.id, { action: 'explode' }, NOW), code('bad_action'));
  R.moderate(db, admin, a.id, { action: 'hide', note: 'تبلیغ' }, NOW);
  assert.deepEqual(rating(db, bid), { c: 0, s: 0 });
  assert.equal(db.prepare('SELECT status FROM review_reports').get().status, 'upheld');
  assert.throws(() => R.moderate(db, admin, a.id, { action: 'hide' }, NOW), code('bad_transition'));
  R.moderate(db, admin, a.id, { action: 'restore' }, NOW);
  R.moderate(db, admin, held.id, { action: 'publish' }, NOW);
  assert.deepEqual(rating(db, bid), { c: 2, s: 8 });
  R.moderate(db, admin, held.id, { action: 'remove' }, NOW);
  assert.deepEqual(rating(db, bid), { c: 1, s: 5 });
  assert.equal(R.moderationQueue(db, new URLSearchParams()).items.length, 0);
  const log = db.prepare('SELECT actor, action FROM review_events WHERE review_id=? ORDER BY id').all(a.id).map(r => `${r.actor}:${r.action}`);
  assert.deepEqual(log, ['customer:created', 'public:reported', `admin:${admin.id}:hide`, `admin:${admin.id}:restore`]);
  assert.throws(() => createPlatformAdmin(db, { phone: '09350000001', password: 'short' }), code('weak_password'));
});

test('auto-complete after 24 h and a single review-request message', async () => {
  const { db, bid, owner } = world();
  const sent = [];
  let t = NOW;
  const app = createApp({ db, now: () => t, adapters: { sms: { send: async m => { sent.push(m); return { ok: true }; } } } });
  const due = booking(db, bid, { status: 'confirmed', endMs: NOW - 25 * HOUR });
  const recent = booking(db, bid, { status: 'confirmed', endMs: NOW - HOUR / 2 });
  const ancient = booking(db, bid, { status: 'confirmed', endMs: NOW - 10 * DAY });
  const unpaid = booking(db, bid, { status: 'confirmed', endMs: NOW - 25 * HOUR, pay: 'pending' });
  const staff = booking(db, bid, { status: 'confirmed', endMs: NOW - 25 * HOUR, phone: normalizePhone(OWNER_PHONE) });
  await app.runReminders();
  const st = id => db.prepare('SELECT status, completed_ms FROM bookings WHERE id=?').get(id);
  assert.deepEqual({ ...st(due.id) }, { status: 'completed', completed_ms: NOW });
  for (const b of [recent, ancient]) assert.equal(st(b.id).status, 'confirmed');
  assert.equal(st(unpaid.id).status, 'cancelled'); // unpaid deposit hold expired; never auto-completed
  assert.equal(st(staff.id).status, 'completed');
  assert.equal(sent.length, 1); // due one only (staff phone gets none); request at max(end + 2 h, now) = now
  assert.match(sent[0].body, new RegExp(`/m/${due.id}\\?t=${due.token}#review`));
  t = NOW + HOUR; await app.runReminders(); assert.equal(sent.length, 1); // never twice
  // Owner marks a fresh booking completed: the request waits until 2 h after the appointment.
  adminSetStatus(db, owner, recent.id, 'completed', NOW + HOUR);
  t = NOW + HOUR + 1; await app.runReminders(); assert.equal(sent.length, 1);
  R.submitReview(db, recent.id, { token: recent.token, rating: 5 }, NOW + HOUR + 2); // reviewed before the message: it is cancelled
  t = NOW + 5 * HOUR; await app.runReminders(); assert.equal(sent.length, 1);
  const other = booking(db, bid, { status: 'confirmed', endMs: NOW + 3 * HOUR });
  adminSetStatus(db, owner, other.id, 'completed', NOW + 4 * HOUR);
  t = NOW + 4 * HOUR + 1; await app.runReminders(); assert.equal(sent.length, 1);
  t = NOW + 5 * HOUR; await app.runReminders(); assert.equal(sent.length, 2);
});

test('rating in /info and /discover appears from 3 published reviews; HTTP review flow end to end', async () => {
  const { db, bid } = world();
  db.prepare("UPDATE businesses SET listed=1, lat=35.75, lng=51.4 WHERE id=?").run(bid);
  createPlatformAdmin(db, { phone: '09350000000', password: 'long-admin-pass' });
  const app = createApp({ db, now: () => NOW, adapters: { sms: { send: async () => ({ ok: true }) } }, limits: { report: 2 } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  try {
    const bs = [booking(db, bid, { name: 'نگار رضایی' }), booking(db, bid), booking(db, bid)];
    assert.deepEqual((await j(`/api/bookings/${bs[0].id}/review?token=${bs[0].token}`))[1].eligible, true);
    assert.equal((await j(`/api/bookings/${bs[0].id}/review?token=x`))[0], 403);
    const [s1, r1] = await j(`/api/bookings/${bs[0].id}/review`, { body: { token: bs[0].token, rating: 5, body: 'عالی' } });
    assert.equal(s1, 201); assert.equal(r1.status, 'published');
    assert.deepEqual((await j(`/api/bookings/${bs[0].id}/review`, { body: { token: bs[0].token, rating: 5 } }))[1].error, 'already_reviewed');
    const conf = booking(db, bid, { status: 'confirmed', endMs: NOW + DAY });
    const [s403, e403] = await j(`/api/bookings/${conf.id}/review`, { body: { token: conf.token, rating: 5 } });
    assert.deepEqual([s403, e403.error, e403.reason], [403, 'not_eligible', 'not_completed']);
    assert.deepEqual((await j('/api/b/leila/info'))[1].rating, { count: 1, average: null });
    await j(`/api/bookings/${bs[1].id}/review`, { body: { token: bs[1].token, rating: 4 } });
    await j(`/api/bookings/${bs[2].id}/review`, { body: { token: bs[2].token, rating: 4 } });
    assert.deepEqual((await j('/api/b/leila/info'))[1].rating, { count: 3, average: 4.3 });
    assert.deepEqual(discover(db, new URLSearchParams(), NOW).results[0].rating, { count: 3, average: 4.3 });
    const [, list] = await j('/api/b/leila/reviews?sort=low');
    assert.deepEqual(list.reviews.map(r => r.rating), [4, 4, 5]); assert.deepEqual(list.summary.distribution, { 1: 0, 2: 0, 3: 0, 4: 2, 5: 1 });
    assert.equal(list.reviews[2].displayName, 'نگار ر.'); assert.equal(list.reviews[0].body, '');
    // owner reply over HTTP; owner token is useless on the platform API
    const owner = (await j('/api/auth/login', { body: { phone: OWNER_PHONE, password: 'pass-12345' } }))[1].token;
    assert.equal((await j(`/api/admin/reviews/${r1.id}/reply`, { token: owner, body: { body: 'ممنون از شما' } }))[0], 200);
    assert.equal((await j('/api/b/leila/reviews'))[1].reviews.find(r => r.id === r1.id).reply.body, 'ممنون از شما');
    assert.equal((await j('/api/admin/reviews', { token: owner }))[1].summary.repliedPct, 33);
    assert.equal((await j('/api/platform/queue', { token: owner }))[0], 401);
    // public report: 202, duplicates fine, rate-limited per IP
    assert.equal((await j(`/api/reviews/${r1.id}/report`, { body: { reason: 'spam' } }))[0], 202);
    assert.equal((await j(`/api/reviews/${r1.id}/report`, { body: { reason: 'spam' } }))[0], 202);
    assert.equal((await j(`/api/reviews/${r1.id}/report`, { body: { reason: 'spam' } }))[0], 429);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM review_reports').get().n, 1);
    // platform admin hides it
    assert.equal((await j('/api/platform/login', { body: { phone: '09350000000', password: 'wrong-password' } }))[0], 401);
    const pa = (await j('/api/platform/login', { body: { phone: '09350000000', password: 'long-admin-pass' } }))[1].token;
    const [, queue] = await j('/api/platform/queue', { token: pa });
    assert.deepEqual(queue.items.map(i => i.id), [r1.id]); assert.equal(queue.items[0].reports[0].reason, 'spam');
    assert.equal((await j(`/api/platform/reviews/${r1.id}/moderate`, { token: pa, body: { action: 'hide', note: 'تست' } }))[1].status, 'hidden');
    assert.deepEqual((await j('/api/b/leila/info'))[1].rating, { count: 2, average: null });
    assert.equal((await j(`/api/admin/reviews/${r1.id}/reply`, { token: owner, body: { body: 'x' } }))[1].error, 'not_published');
    assert.equal((await fetch(base + '/platform')).status, 200);
  } finally { app.server.close(); }
});

test('demo seed builds a consistent marketplace with reviews and a moderation queue', async () => {
  const { buildDemo } = await import('../src/demo.js');
  const { db } = buildDemo();
  const leila = db.prepare("SELECT id, rating_count FROM businesses WHERE slug='leila'").get();
  assert.ok(leila.rating_count >= 10, `leila has ${leila.rating_count} reviews`);
  assert.deepEqual(R.recomputeRatings(db), []);
  assert.ok(R.moderationQueue(db, new URLSearchParams()).items.length >= 2);
  const card = discover(db, new URLSearchParams({ q: 'ماهان' }), NOW).results[0];
  assert.deepEqual(card.rating, { count: 2, average: null }); // below the threshold: shown as "new"
});

test('migration: a database from before reviews opens, gains the new columns, keeps its rows, and re-opens', () => {
  const file = join(tmpdir(), `nobatyar-mig-${process.pid}-${Date.now()}.db`);
  try {
    const raw = new DatabaseSync(file);
    raw.exec(SCHEMA.split('CREATE TABLE IF NOT EXISTS reviews(')[0]); // first-release tables only, no migrations
    raw.exec("INSERT INTO businesses(slug,name) VALUES('old','قدیمی')");
    raw.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(file);
      const b = db.prepare('SELECT rating_count, rating_sum, listed FROM businesses').get();
      assert.deepEqual({ ...b }, { rating_count: 0, rating_sum: 0, listed: 0 });
      const cols = db.prepare('PRAGMA table_info(bookings)').all().map(c => c.name);
      assert.ok(cols.includes('completed_ms') && cols.includes('created_by') && cols.includes('pay_status'));
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='review_reports'").get());
      db.close();
    }
  } finally { rmSync(file, { force: true }); }
});
