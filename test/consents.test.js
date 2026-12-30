import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createBooking } from '../src/booking.js';
import { issuePhoneProof } from '../src/otp.js';
import { runDueReminders, notifyConfirmation } from '../src/notifier.js';
import { makeAssistant } from '../src/assistant/engine.js';
import { parseConsentCommand, mayMessage, setConsent, applyConsentCommand } from '../src/consents.js';

// Phase 1 step 2 (N10): customers control reminders and offers; transactional messages always go.
const NOW = Date.parse('2026-12-02T05:00:00Z');
const PHONE = '09121112233', E164 = '+989121112233';
const capture = () => { const sent = []; return { name: 'sms', sent, async send(m) { sent.push(m); return { ok: true }; } }; };
const consents = db => db.prepare('SELECT business_id, customer_id, purpose, status, source FROM customer_consents ORDER BY id').all();

function booked() {
  const db = openDb(); const bid = seedSalon(db);
  const start = '2026-12-05T06:30:00.000Z'; // Saturday 10:00 Tehran
  const { booking, token } = createBooking(db, 'leila', { serviceId: 1, start, name: 'مریم احمدی', phone: PHONE }, NOW);
  return { db, bid, booking, token, start };
}

test('opt-out words count only as the whole message', () => {
  for (const t of ['STOP', ' stop ', 'لغو11', 'لغو ۱۱', 'لغو۱۱', 'توقف', 'لغو پیامک', 'توقف!']) assert.equal(parseConsentCommand(t), 'stop', t);
  for (const t of ['START', 'شروع پیامک']) assert.equal(parseConsentCommand(t), 'start', t);
  for (const t of ['لغو', 'نوبتم را لغو کن', 'شروع', 'توقف نوبت فردا', 'stop the booking', '', null]) assert.equal(parseConsentCommand(t), null, String(t));
});

test('defaults: service messages allowed, marketing only after explicit consent; history is append-only', () => {
  const { db, bid, booking } = booked();
  const cid = booking.customer_id;
  assert.equal(mayMessage(db, bid, cid, 'service'), true);
  assert.equal(mayMessage(db, bid, cid, 'marketing'), false, 'no consent assumed for offers');
  assert.equal(setConsent(db, { businessId: bid, customerId: cid, purpose: 'service', status: 'withdrawn', source: 'test', now: NOW }), true);
  assert.equal(setConsent(db, { businessId: bid, customerId: cid, purpose: 'service', status: 'withdrawn', source: 'test', now: NOW }), false, 'no duplicate row');
  setConsent(db, { businessId: bid, customerId: cid, purpose: 'service', status: 'granted', source: 'test', now: NOW + 1 });
  setConsent(db, { businessId: bid, customerId: cid, purpose: 'marketing', status: 'granted', source: 'test', now: NOW + 2 });
  assert.equal(mayMessage(db, bid, cid, 'service'), true); assert.equal(mayMessage(db, bid, cid, 'marketing'), true);
  assert.deepEqual(consents(db).map(r => `${r.purpose}:${r.status}`), ['service:withdrawn', 'service:granted', 'marketing:granted']);
});

test('reminders are not sent after the customer stopped them; the booking confirmation still is', async () => {
  const { db, bid, booking, token, start } = booked();
  setConsent(db, { businessId: bid, customerId: booking.customer_id, purpose: 'service', status: 'withdrawn', source: 'test', now: NOW });
  const sms = capture();
  const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(bid);
  assert.equal(await notifyConfirmation(db, { sms }, business, booking, token, 'https://x.test', NOW), 'sent', 'transactional always goes');
  const sentBefore = sms.sent.length;
  const due = Date.parse(start) - 2 * 3600_000 + 1;
  assert.equal(await runDueReminders(db, { sms }, 'https://x.test', due), 0);
  assert.equal(sms.sent.length, sentBefore, 'no reminder left');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM reminders WHERE booking_id=? AND kind IN('24h','2h') AND sent_ms IS NULL").get(booking.id).n, 0, 'dropped, not retried');
});

test('a STOP applies to every salon of that phone; a choice on one salon page stays with that salon', () => {
  const { db, bid } = booked();
  const other = Number(db.prepare("INSERT INTO businesses(slug,name) VALUES('b2','B2')").run().lastInsertRowid);
  const c2 = Number(db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?)').run(other, E164, 'مریم').lastInsertRowid);
  const c1 = db.prepare('SELECT id FROM customers WHERE business_id=?').get(bid).id;
  setConsent(db, { businessId: bid, customerId: c1, purpose: 'service', status: 'withdrawn', source: 'customer:manage_page', now: NOW });
  assert.equal(mayMessage(db, other, c2, 'service'), true, 'one salon page does not change another salon');
  assert.deepEqual(applyConsentCommand(db, { phone: E164, command: 'stop', source: 'customer:assistant', now: NOW }), { customers: 2, changed: 2 });
  assert.equal(mayMessage(db, other, c2, 'service'), false); assert.equal(mayMessage(db, other, c2, 'marketing'), false);
  applyConsentCommand(db, { phone: E164, command: 'start', source: 'customer:assistant', now: NOW + 1 });
  assert.equal(mayMessage(db, other, c2, 'service'), true); assert.equal(mayMessage(db, other, c2, 'marketing'), false, 'START does not opt in to offers');
});

test('HTTP: the booking link reads and changes the choices; a wrong token cannot; the owner sees them', async () => {
  const { db, bid, booking, token } = booked();
  seedOwner(db, bid, '09121234567', 'pass-12345');
  const app = createApp({ db, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, body, auth) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) }, body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };
  try {
    assert.deepEqual((await j(`/api/bookings/${booking.id}/preferences?token=${token}`))[1], { service: true, marketing: false });
    assert.equal((await j(`/api/bookings/${booking.id}/preferences?token=${'0'.repeat(32)}`))[0], 403);
    assert.equal((await j(`/api/bookings/${booking.id}/preferences`, { token: 'nope', service: false }))[0], 403);
    const [st, p] = await j(`/api/bookings/${booking.id}/preferences`, { token, service: false, marketing: true });
    assert.equal(st, 200); assert.deepEqual(p, { service: false, marketing: true });
    assert.ok(consents(db).every(r => r.source === 'customer:manage_page'));
    const [, login] = await j('/api/auth/login', { phone: '09121234567', password: 'pass-12345' });
    const [, list] = await j('/api/admin/customers', null, login.token);
    assert.deepEqual(list.find(c => c.id === booking.customer_id).messages, { service: false, marketing: true });
  } finally { app.server.close(); }
});

test('HTTP: an opt-out has its own rate limit, separate from review writes', async () => {
  const { db, booking, token } = booked();
  const app = createApp({ db, now: () => NOW, limits: { reviewWrite: 0, preferences: 1 } });
  await new Promise(r => app.server.listen(0, r));
  const post = async service => (await fetch(`http://127.0.0.1:${app.server.address().port}/api/bookings/${booking.id}/preferences`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, service }) })).status;
  try {
    assert.equal(await post(false), 200, 'review writes used up, opt-out still works');
    assert.equal(await post(true), 429, 'its own limit applies');
    assert.equal(mayMessage(db, booking.business_id, booking.customer_id, 'service'), false);
  } finally { app.server.close(); }
});

test('assistant: STOP asks for the verified phone first, then stops messages; "cancel my booking" is not a STOP', async () => {
  const { db, booking } = booked();
  const a = makeAssistant({ db, now: () => NOW, placeBooking: async () => { throw new Error('unused'); } });
  const r1 = await a.handle({ text: 'لغو ۱۱' });
  assert.ok(r1.reply.find(c => c.kind === 'verify'), 'identity first');
  assert.equal(consents(db).length, 0);
  const { proof } = issuePhoneProof(db, E164, NOW);
  const r2 = await a.handle({ conversationId: r1.conversationId, action: { type: 'verified', phone: PHONE, proof } });
  assert.match(r2.reply.map(c => c.text || '').join(' '), /دیگر یادآوری/);
  assert.equal(mayMessage(db, booking.business_id, booking.customer_id, 'service'), false);
  assert.ok(consents(db).every(r => r.source === 'customer:assistant'));
  const r3 = await a.handle({ conversationId: r1.conversationId, text: 'نوبتم را لغو کن' });
  assert.ok(!r3.reply.some(c => /یادآوری/.test(c.text || '')), 'a cancel request is handled as a cancel, not as STOP');
  const r4 = await a.handle({ conversationId: r1.conversationId, text: 'شروع پیامک' });
  assert.match(r4.reply.map(c => c.text || '').join(' '), /دوباره فعال/);
  assert.equal(mayMessage(db, booking.business_id, booking.customer_id, 'service'), true);
});
