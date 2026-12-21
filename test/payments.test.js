import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA, migrate } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { makeZarinpal } from '../src/payments/zarinpal.js';
import { depositAmount, expirePending } from '../src/payments/service.js';

const MID = '12345678-1234-1234-1234-123456789012';
const NOW = Date.parse('2026-12-02T05:00:00Z');
const reply = (obj, status = 200) => async () => ({ status, json: async () => obj });

test('zarinpal: request body, StartPay url, error mapping, verify 100/101/-50, network failure', async () => {
  let seen;
  const ok = makeZarinpal({ merchantId: MID, fetchImpl: async (u, o) => { seen = { u, body: JSON.parse(o.body) }; return { status: 200, json: async () => ({ data: { code: 100, authority: 'A0001', fee: 1 }, errors: [] }) }; } });
  const r = await ok.request({ amountRial: 2400000, description: 'd', callbackUrl: 'https://x.ir/pay/callback', mobile: '09121234567' });
  assert.deepEqual([r.ok, r.payUrl], [true, 'https://payment.zarinpal.com/pg/StartPay/A0001']);
  assert.equal(seen.u, 'https://payment.zarinpal.com/pg/v4/payment/request.json');
  assert.deepEqual([seen.body.merchant_id, seen.body.amount, seen.body.callback_url, seen.body.metadata.mobile], [MID, 2400000, 'https://x.ir/pay/callback', '09121234567']);
  const sb = makeZarinpal({ merchantId: MID, sandbox: true, fetchImpl: reply({ data: { code: 100, authority: 'A2' }, errors: [] }) });
  assert.equal((await sb.request({ amountRial: 1 })).payUrl, 'https://sandbox.zarinpal.com/pg/StartPay/A2');
  const bad = makeZarinpal({ merchantId: MID, fetchImpl: reply({ data: [], errors: { code: -9, message: 'x' } }, 400) });
  const br = await bad.request({ amountRial: 1 }); assert.equal(br.ok, false); assert.equal(br.code, -9); assert.match(br.error, /نامعتبر/);
  const v100 = makeZarinpal({ merchantId: MID, fetchImpl: reply({ data: { code: 100, ref_id: 777 }, errors: [] }) });
  assert.deepEqual(await v100.verify({ amountRial: 1, authority: 'A' }), { ok: true, refId: '777', repeated: false });
  const v101 = makeZarinpal({ merchantId: MID, fetchImpl: reply({ data: { code: 101, ref_id: 777 }, errors: [] }) });
  assert.equal((await v101.verify({ amountRial: 1, authority: 'A' })).repeated, true);
  const v50 = makeZarinpal({ merchantId: MID, fetchImpl: reply({ data: [], errors: { code: -50 } }, 400) });
  assert.equal((await v50.verify({ amountRial: 1, authority: 'A' })).ok, false);
  const net = makeZarinpal({ merchantId: MID, fetchImpl: async () => { throw new Error('down'); } });
  const nv = await net.verify({ amountRial: 1, authority: 'A' }); assert.equal(nv.ok, false); assert.equal(nv.retry, true);
  assert.throws(() => makeZarinpal({ merchantId: 'short' }));
});

test('depositAmount: percent, rounding to 1000 toman, zero cases', () => {
  assert.equal(depositAmount({ deposit_percent: 30 }, { price: 800000 }), 240000);
  assert.equal(depositAmount({ deposit_percent: 33 }, { price: 100000 }), 33000);
  assert.equal(depositAmount({ deposit_percent: 0 }, { price: 800000 }), 0);
  assert.equal(depositAmount({ deposit_percent: 30 }, { price: 0 }), 0);
  assert.equal(depositAmount({ deposit_percent: 1 }, { price: 10000 }), 0); // below the gateway minimum
});

test('migration adds the new columns once and keeps old data', () => {
  const db = new DatabaseSync(':memory:'); db.exec(SCHEMA);
  db.exec("INSERT INTO businesses(slug,name) VALUES('a','A')");
  migrate(db); migrate(db);
  assert.equal(db.prepare('SELECT deposit_percent FROM businesses').get().deposit_percent, 0);
  assert.ok(db.prepare('PRAGMA table_info(bookings)').all().some(c => c.name === 'pay_status'));
});

function fakeGateway() {
  const g = { calls: [], verifyFail: false, requestFail: false, name: 'fake' };
  g.request = async a => { g.calls.push(['request', a]); return g.requestFail ? { ok: false, error: 'گیت‌وی خطا داد' } : { ok: true, authority: 'AUTH' + g.calls.length, payUrl: 'https://pay.example/StartPay/AUTH' + g.calls.length }; };
  g.verify = async a => { g.calls.push(['verify', a]); return g.verifyFail ? { ok: false, error: 'x', code: -50 } : { ok: true, refId: '555' }; };
  return g;
}
async function boot(gateway, percent = 30) {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  db.prepare('UPDATE businesses SET deposit_percent=?').run(percent);
  let now = NOW;
  const app = createApp({ db, gateway, now: () => now, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { 'content-type': 'application/json', ...(o?.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o?.body && JSON.stringify(o.body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return [r.status, d, r]; };
  const close = () => app.server.close();
  return { db, app, j, setNow: v => { now = v; }, close };
}
const book = async (j, slot, phone = '09121111111') => j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slot.start, name: 'مریم', phone, channel: 'web' } });

test('deposit flow: pending hold -> callback OK verifies stored amount -> confirmed, reminders + SMS once', async () => {
  const g = fakeGateway(), { db, j, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [st, bk] = await book(j, slots[0]);
    assert.equal(st, 201); assert.ok(bk.payUrl.startsWith('https://pay.example/')); assert.equal(bk.payStatus, 'pending');
    const price = db.prepare('SELECT price FROM services WHERE id=1').get().price;
    assert.equal(bk.depositToman, Math.round(price * 0.3 / 1000) * 1000);
    assert.equal(g.calls[0][1].amountRial, bk.depositToman * 10); assert.equal(g.calls[0][1].callbackUrl, 'https://nobat.example/pay/callback');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reminders').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications').get().n, 0);
    await book(j, slots[0], '09122222222'); // the second staff member can take the same time
    assert.equal((await book(j, slots[0], '09123333333'))[0], 409); // pending holds block the slot (at most two staff)
    const authority = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
    const [cs, , res] = await j(`/pay/callback?Authority=${authority}&Status=OK&amount=1`);
    assert.equal(cs, 302); assert.equal(res.headers.get('location'), `/m/${bk.id}?t=${bk.token}&pay=paid`);
    const v = g.calls.find(c => c[0] === 'verify')[1]; assert.equal(v.amountRial, bk.depositToman * 10); // never the query-string amount
    assert.equal(db.prepare('SELECT pay_status FROM bookings WHERE id=?').get(bk.id).pay_status, 'paid');
    assert.equal(db.prepare('SELECT ref_id,status FROM payments WHERE booking_id=?').get(bk.id).ref_id, '555');
    assert.ok(db.prepare('SELECT COUNT(*) n FROM reminders WHERE booking_id=?').get(bk.id).n > 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(bk.id).n, 1);
    await j(`/pay/callback?Authority=${authority}&Status=OK`); // replay / double-click
    assert.equal(g.calls.filter(c => c[0] === 'verify').length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(bk.id).n, 1);
    assert.equal((await j(`/pay/callback?Authority=NOPE&Status=OK`))[0], 404);
  } finally { close(); }
});

test('deposit flow: NOK or failed verify releases the slot; gateway down releases it too', async () => {
  const g = fakeGateway(), { db, j, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, a] = await book(j, slots[0]);
    const au = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(a.id).authority;
    const [, , r1] = await j(`/pay/callback?Authority=${au}&Status=NOK`);
    assert.match(r1.headers.get('location'), /pay=failed$/);
    assert.equal(db.prepare('SELECT status,pay_status FROM bookings WHERE id=?').get(a.id).pay_status, 'failed');
    assert.equal(g.calls.some(c => c[0] === 'verify'), false);
    const [s2, b2] = await book(j, slots[0]); assert.equal(s2, 201); // slot is free again
    g.verifyFail = true;
    const au2 = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(b2.id).authority;
    assert.match((await j(`/pay/callback?Authority=${au2}&Status=OK`))[2].headers.get('location'), /pay=failed$/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reminders').get().n, 0);
    g.requestFail = true;
    const [s3, e3] = await book(j, slots[0]); assert.equal(s3, 502); assert.equal(e3.error, 'gateway_error');
    g.requestFail = false; assert.equal((await book(j, slots[0]))[0], 201); // not stuck
    const [, list] = await j('/api/b/leila/info'); assert.equal(list.depositPercent, 30);
  } finally { close(); }
});

test('unpaid holds expire after 15 minutes; late callback does not capture money', async () => {
  const g = fakeGateway(), { db, j, setNow, app, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, a] = await book(j, slots[0]);
    const au = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(a.id).authority;
    setNow(NOW + 14 * 60000); assert.equal(expirePending(db, NOW + 14 * 60000), 0);
    g.verifyFail = true; // the gateway says this payment was not made
    setNow(NOW + 16 * 60000); await app.runReminders();
    assert.equal(db.prepare('SELECT status,pay_status FROM bookings WHERE id=?').get(a.id).pay_status, 'expired');
    assert.equal(g.calls.filter(c => c[0] === 'verify').length, 1, 'asked the gateway once before releasing (N3)');
    const [, , r] = await j(`/pay/callback?Authority=${au}&Status=OK`);
    assert.match(r.headers.get('location'), /pay=expired$/);
    assert.equal(g.calls.filter(c => c[0] === 'verify').length, 1, 'a late callback does not verify (capture) again');
  } finally { close(); }
});

test('no gateway + deposit configured => 503 (never silently skip the deposit); deposit 0 books normally', async () => {
  const a = await boot(null, 30);
  try {
    const [, slots] = await a.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [s, e] = await book(a.j, slots[0]); assert.equal(s, 503); assert.equal(e.error, 'payments_unavailable');
    assert.equal(a.db.prepare('SELECT COUNT(*) n FROM bookings').get().n, 0);
    assert.equal((await a.j('/api/b/leila/info'))[1].depositPercent, 0);
  } finally { a.close(); }
  const b = await boot(fakeGateway(), 0);
  try {
    const [, slots] = await b.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [s, bk] = await book(b.j, slots[0]); assert.equal(s, 201); assert.equal(bk.payUrl, undefined); assert.equal(bk.payStatus, 'none');
  } finally { b.close(); }
});

test('owner can set deposit percent (validated); panel hides failed holds and unpaid revenue', async () => {
  const g = fakeGateway(), { db, j, close } = await boot(g, 0);
  try {
    assert.equal((await j('/api/admin/settings', { method: 'POST', body: { depositPercent: 30 } }))[0], 401);
    const [, lg] = await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } });
    const token = lg.token;
    for (const bad of [150, -1, 'x', 12.5]) assert.equal((await j('/api/admin/settings', { method: 'POST', token, body: { depositPercent: bad } }))[0], 400);
    assert.equal((await j('/api/admin/settings', { method: 'POST', token, body: { depositPercent: 30 } }))[1].depositPercent, 30);
    assert.equal((await j('/api/admin/me', { token }))[1].business.depositPercent, 30);
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, bk] = await book(j, slots[0]);
    const list = async () => (await j('/api/admin/bookings?date=2026-12-05', { token }))[1];
    let l = await list(); assert.equal(l.bookings.length, 1); assert.equal(l.bookings[0].pay_status, 'pending'); assert.equal(l.stats.revenue, 0);
    const au = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
    await j(`/pay/callback?Authority=${au}&Status=NOK`);
    l = await list(); assert.equal(l.bookings.length, 0); assert.equal(l.stats.cancelled, 0);
  } finally { close(); }
});

test('deposit flow: two simultaneous callbacks for one payment confirm once (one SMS, one set of reminders)', async () => {
  const g = fakeGateway();
  const verify = g.verify;
  g.verify = async a => { await new Promise(r => setTimeout(r, 30)); return verify(a); }; // both callbacks wait inside verify together
  const { db, j, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, bk] = await book(j, slots[0]);
    const au = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
    const [a, b] = await Promise.all([j(`/pay/callback?Authority=${au}&Status=OK`), j(`/pay/callback?Authority=${au}&Status=OK`)]);
    for (const [st, , res] of [a, b]) { assert.equal(st, 302); assert.match(res.headers.get('location'), /pay=paid$/); }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(bk.id).n, 1);
    const kinds = db.prepare('SELECT kind, COUNT(*) n FROM reminders WHERE booking_id=? GROUP BY kind').all(bk.id);
    assert.ok(kinds.length > 0);
    for (const k of kinds) assert.equal(k.n, 1, `one ${k.kind} reminder`);
    assert.equal(db.prepare('SELECT status FROM payments WHERE booking_id=?').get(bk.id).status, 'paid');
  } finally { close(); }
});

test('N3: a customer who paid but never came back is confirmed at expiry, with one confirmation message', async () => {
  const g = fakeGateway(), { db, j, setNow, app, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, a] = await book(j, slots[0]);
    setNow(NOW + 16 * 60000); await app.runReminders();
    assert.deepEqual({ ...db.prepare('SELECT status,pay_status FROM bookings WHERE id=?').get(a.id) }, { status: 'confirmed', pay_status: 'paid' });
    assert.equal(db.prepare('SELECT status FROM payments WHERE booking_id=?').get(a.id).status, 'paid');
    const v = g.calls.find(c => c[0] === 'verify')[1]; assert.equal(v.amountRial, a.depositToman * 10); // the stored amount
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(a.id).n, 1);
    setNow(NOW + 17 * 60000); await app.runReminders();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(a.id).n, 1, 'never twice');
  } finally { close(); }
});

test('N3: gateway unreachable at expiry -> the hold waits, then is released after the grace period', async () => {
  const g = fakeGateway(), { db, j, setNow, app, close } = await boot(g);
  g.verify = async a => { g.calls.push(['verify', a]); return { ok: false, error: 'network', retry: true }; };
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, a] = await book(j, slots[0]);
    setNow(NOW + 16 * 60000); await app.runReminders();
    assert.equal(db.prepare('SELECT pay_status FROM bookings WHERE id=?').get(a.id).pay_status, 'pending');
    setNow(NOW + 76 * 60000); await app.runReminders();
    assert.equal(db.prepare('SELECT pay_status FROM bookings WHERE id=?').get(a.id).pay_status, 'expired');
  } finally { close(); }
});

test('N2: a payment verified after its hold was released opens a manual refund instead of only logging', async () => {
  const g = fakeGateway();
  let gate; const waiting = new Promise(r => { gate = r; });
  const verify = g.verify;
  const { db, j, close } = await boot(g);
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, a] = await book(j, slots[0]);
    const au = db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(a.id).authority;
    g.verify = async x => { await waiting; return verify(x); }; // the callback waits inside verify...
    const cb = j(`/pay/callback?Authority=${au}&Status=OK`);
    await new Promise(r => setTimeout(r, 30));
    expirePending(db, NOW + 16 * 60000); // ...while the hold expires
    gate();
    const [, , res] = await cb;
    assert.match(res.headers.get('location'), /pay=expired$/);
    const p = db.prepare('SELECT * FROM payments WHERE booking_id=?').get(a.id);
    assert.equal(p.status, 'paid'); assert.equal(p.ref_id, '555'); // the money was taken: the record says so
    const r = db.prepare('SELECT * FROM refunds WHERE payment_id=?').get(p.id);
    assert.equal(r.status, 'manual'); assert.equal(r.amount_toman, p.amount_toman); assert.equal(r.actor, 'system:late_payment');
    assert.equal(db.prepare('SELECT status FROM bookings WHERE id=?').get(a.id).status, 'cancelled');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(a.id).n, 0, 'no confirmation for a released slot');
  } finally { close(); }
});

test('N3: the mock gateway never auto-confirms an abandoned demo payment', async () => {
  const { makeMockGateway } = await import('../src/payments/zarinpal.js');
  const m = makeMockGateway({ baseUrl: 'http://x.test' });
  assert.equal((await m.verify({ authority: 'A', reconcile: true })).ok, false);
  assert.equal((await m.verify({ authority: 'A' })).ok, true);
});
