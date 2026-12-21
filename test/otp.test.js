import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { defaultAdapters, restrictTo } from '../src/channels/index.js';
import { makeKavenegarAdapter } from '../src/channels/kavenegar.js';
import * as O from '../src/otp.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');
const PHONE = '09121112233', E164 = '+989121112233';
const code = c => e => e.code === c;

/** SMS adapter that records what would be sent; `fail` makes it report a provider error. */
function capture({ fail = false } = {}) {
  const sent = [];
  return { name: 'sms', sent, last: () => /(\d{5})/.exec(sent.at(-1)?.body || '')?.[1], async send({ to, body }) { sent.push({ to, body }); return fail ? { ok: false, error: 'status 418' } : { ok: true }; } };
}

test('OTP: code is hashed, single use, and counts wrong tries', async () => {
  const db = openDb(), sms = capture();
  const r = await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW });
  assert.deepEqual(r, { ok: true, length: 5, ttlSec: 120, resendSec: 60 });
  const c = sms.last();
  assert.equal(sms.sent[0].to, E164); assert.match(c, /^\d{5}$/);
  const row = db.prepare('SELECT * FROM otp_codes').get();
  assert.ok(!row.code_hash.includes(c), 'only an HMAC is stored');
  assert.ok(!db.prepare('SELECT body FROM notifications').get().body.includes(c), 'audit row has no code');
  const wrong = c === '11111' ? '22222' : '11111';
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: wrong }, NOW + 1000), e => e.code === 'otp_invalid' && e.details.triesLeft === 4);
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'panel_login', code: c }, NOW + 1000), code('otp_expired'), 'purpose is part of the code');
  // Persian digits and spaces are accepted.
  const faCode = c.replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]).split('').join(' ');
  assert.equal(O.verifyOtp(db, { phone: '۰۹۱۲۱۱۱۲۲۳۳', purpose: 'booking', code: faCode }, NOW + 2000), E164);
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: c }, NOW + 3000), code('otp_expired'), 'single use');
});

test('OTP: expiry, lockout after 5 wrong tries, resend cooldown and hourly cap', async () => {
  const db = openDb(), sms = capture();
  await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW });
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: sms.last() }, NOW + O.OTP_TTL_MS + 1), code('otp_expired'));

  await assert.rejects(O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW + 30_000 }), e => e.code === 'otp_cooldown' && e.details.retryAfterSec === 30);
  let t = NOW + 61_000;
  await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: t });
  const good = sms.last(), bad = good === '99999' ? '88888' : '99999';
  for (let i = 1; i < O.OTP_MAX_TRIES; i++) assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: bad }, t + i), code('otp_invalid'));
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: bad }, t + 10), code('otp_locked'));
  assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: good }, t + 11), code('otp_expired'), 'locked code is dead even if right');

  // A new code replaces the old one.
  t += 61_000; await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: t }); const first = sms.last();
  t += 61_000; await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: t }); const second = sms.last();
  if (first !== second) assert.throws(() => O.verifyOtp(db, { phone: PHONE, purpose: 'booking', code: first }, t + 1), code('otp_invalid'));
  // 4 codes in the last hour so far: the 5th is allowed, the 6th refused.
  t += 61_000; await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: t });
  await assert.rejects(O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: t + 61_000 }), code('too_many_attempts'));
  await assert.rejects(O.requestOtp(db, sms, { phone: 'nope', purpose: 'booking' }, { now: t }), code('bad_phone'));
  await assert.rejects(O.requestOtp(db, sms, { phone: PHONE, purpose: 'admin' }, { now: t }), code('bad_purpose'));
});

test('OTP: provider failure drops the code and reports sms_failed', async () => {
  const db = openDb(), sms = capture({ fail: true });
  const err = console.error; console.error = () => {};
  try { await assert.rejects(O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW }), e => e.code === 'sms_failed' && e.status === 502); }
  finally { console.error = err; }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM otp_codes').get().n, 0, 'failed code is dropped, so retry is not blocked');
  assert.equal(db.prepare('SELECT status FROM notifications').get().status, 'failed');
});

test('OTP text: WebOTP line only on https', () => {
  assert.ok(!O.otpText('12345', 'http://localhost:3000').includes('#12345'));
  assert.ok(O.otpText('12345', 'https://nobatyar.ir/x').endsWith('@nobatyar.ir #12345'));
});

test('Kavenegar adapter: OTP via verify/lookup template, plain send otherwise', async () => {
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push({ url, body: new URLSearchParams(o.body) }); return { ok: true, json: async () => ({ return: { status: 200 }, entries: [{ messageid: 7 }] }) }; };
  const withTpl = makeKavenegarAdapter({ apiKey: 'K', otpTemplate: 'nobatyar-otp', fetchImpl });
  assert.deepEqual(await withTpl.sendOtp({ to: E164, code: '12345' }), { ok: true, id: '7', error: undefined });
  assert.ok(calls[0].url.endsWith('/v1/K/verify/lookup.json'));
  assert.deepEqual(Object.fromEntries(calls[0].body), { receptor: '09121112233', token: '12345', template: 'nobatyar-otp' });
  const plain = makeKavenegarAdapter({ apiKey: 'K', fetchImpl });
  assert.equal(plain.sendOtp, undefined, 'falls back to send() with the OTP text');
  const down = makeKavenegarAdapter({ apiKey: 'K', otpTemplate: 't', fetchImpl: async () => { throw new Error('offline'); } });
  assert.match((await down.sendOtp({ to: E164, code: '1' })).error, /network error/);
});

test('SMS allowlist: only listed numbers reach the provider; OTP falls back to the text body', async () => {
  const real = capture();
  const log = console.log; console.log = () => {};
  try {
    const sms = restrictTo(real, ['+989173058467']);
    await sms.send({ to: '+989121112233', body: 'x' });
    assert.equal(real.sent.length, 0, 'sample number stays dry-run');
    const db = openDb();
    const listed = await O.requestOtp(db, sms, { phone: '09173058467', purpose: 'booking' }, { now: NOW });
    assert.equal(listed.devNotSent, undefined, 'a real SMS left: no development note');
    assert.equal(real.sent.length, 1); assert.equal(real.sent[0].to, '+989173058467');
    assert.equal(O.verifyOtp(db, { phone: '09173058467', purpose: 'booking', code: real.last() }, NOW + 1), '+989173058467');
    const skipped = await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW });
    assert.equal(real.sent.length, 1, 'OTP to a non-listed number is not sent');
    assert.equal(skipped.devNotSent, true, 'the page can say honestly that no SMS left');
    assert.equal(restrictTo(real, []), real, 'empty allowlist = no restriction');
  } finally { console.log = log; }
});

test('OTP: dry-run SMS adapter flags devNotSent, the same for panel login with or without an account', async () => {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  const sms = defaultAdapters().sms;
  assert.equal(sms.wouldSend('+989121112233'), false);
  const booking = await O.requestOtp(db, sms, { phone: PHONE, purpose: 'booking' }, { now: NOW });
  assert.deepEqual(booking, { ok: true, length: 5, ttlSec: 120, resendSec: 60, devNotSent: true });
  const known = await O.requestOtp(db, sms, { phone: '09121234567', purpose: 'panel_login' }, { now: NOW });
  const unknown = await O.requestOtp(db, sms, { phone: '09129998877', purpose: 'panel_login' }, { now: NOW });
  assert.deepEqual(known, unknown, 'the flag does not reveal which numbers have accounts');
});

async function serve(opts) {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  const sms = capture();
  const app = createApp({ db, now: () => opts.now(), adapters: { ...defaultAdapters(), sms }, ...opts.app });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, { body, token } = {}) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };
  return { db, sms, j, close: () => app.server.close() };
}

test('HTTP: booking requires a verified phone when booking OTP is on', async () => {
  let now = NOW;
  const s = await serve({ now: () => now, app: { bookingOtp: true } });
  try {
    assert.equal((await s.j('/api/b/leila/info'))[1].otpRequired, true);
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const bk = extra => ({ serviceId: 1, start: slots[0].start, name: 'مریم احمدی', phone: PHONE, ...extra });
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk() }))[1].error, 'phone_unverified');
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk({ phoneProof: 'f'.repeat(64) }) }))[1].error, 'phone_unverified');

    assert.equal((await s.j('/api/otp/request', { body: { phone: PHONE, purpose: 'booking' } }))[0], 200);
    assert.equal((await s.j('/api/otp/verify', { body: { phone: PHONE, purpose: 'panel_login', code: s.sms.last() } }))[1].error, 'bad_purpose');
    const [vs, v] = await s.j('/api/otp/verify', { body: { phone: PHONE, purpose: 'booking', code: s.sms.last() } });
    assert.equal(vs, 200); assert.match(v.proof, /^[a-f0-9]{64}$/); assert.equal(v.expiresInSec, 900);
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk({ phone: '09129998877', phoneProof: v.proof }) }))[1].error, 'phone_unverified', 'proof is bound to the number');
    const [st, booked] = await s.j('/api/b/leila/bookings', { body: bk({ phone: '+989121112233', phoneProof: v.proof }) });
    assert.equal(st, 201); assert.ok(booked.token);
    now += O.PROOF_TTL_MS + 1;
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk({ start: slots[1].start, phoneProof: v.proof }) }))[1].error, 'phone_unverified', 'proof expires');
  } finally { s.close(); }
});

test('HTTP: booking without OTP still works when it is off (default)', async () => {
  const s = await serve({ now: () => NOW, app: {} });
  try {
    assert.equal((await s.j('/api/b/leila/info'))[1].otpRequired, false);
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    assert.equal((await s.j('/api/b/leila/bookings', { body: { serviceId: 1, start: slots[0].start, name: 'مریم', phone: PHONE } }))[0], 201);
  } finally { s.close(); }
});

test('HTTP: panel login by SMS code, without revealing which numbers have accounts', async () => {
  let now = NOW;
  const s = await serve({ now: () => now, app: {} });
  try {
    const unknown = await s.j('/api/otp/request', { body: { phone: '09130000000', purpose: 'panel_login' } });
    const known = await s.j('/api/otp/request', { body: { phone: '09121234567', purpose: 'panel_login' } });
    assert.deepEqual(unknown, known, 'same answer for unknown and known numbers');
    assert.equal(s.sms.sent.length, 1, 'only the real account gets an SMS'); assert.equal(s.sms.sent[0].to, '+989121234567');
    assert.equal((await s.j('/api/auth/otp', { body: { phone: '09130000000', code: '12345' } }))[1].error, 'otp_invalid');
    assert.equal((await s.j('/api/auth/otp', { body: { phone: 'garbage', code: '12345' } }))[1].error, 'otp_invalid');
    const [ls, l] = await s.j('/api/auth/otp', { body: { phone: '09121234567', code: s.sms.last() } });
    assert.equal(ls, 200); assert.equal(l.user.role, 'owner');
    assert.equal((await s.j('/api/admin/me', { token: l.token }))[0], 200);
    assert.equal((await s.j('/api/auth/otp', { body: { phone: '09121234567', code: s.sms.last() } }))[1].error, 'otp_expired', 'code works once');
  } finally { s.close(); }
});

test('HTTP: per-IP limit on code requests', async () => {
  const s = await serve({ now: () => NOW, app: { limits: { otpSend: 2 } } });
  try {
    const st = [];
    for (const p of ['09121000001', '09121000002', '09121000003']) st.push((await s.j('/api/otp/request', { body: { phone: p, purpose: 'booking' } }))[0]);
    assert.deepEqual(st, [200, 200, 429]);
  } finally { s.close(); }
});

test('N1: one phone proof places at most 3 bookings; a failed booking gives its use back; the proof still reads after', async () => {
  const s = await serve({ now: () => NOW, app: { bookingOtp: true } });
  try {
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    await s.j('/api/otp/request', { body: { phone: PHONE, purpose: 'booking' } });
    const [, v] = await s.j('/api/otp/verify', { body: { phone: PHONE, purpose: 'booking', code: s.sms.last() } });
    const ok = []; // times at least 2 h apart, so no two bookings overlap
    for (const x of slots) if (ok.every(y => Math.abs(Date.parse(x.start) - Date.parse(y.start)) >= 2 * 3600_000)) ok.push(x);
    assert.ok(ok.length >= 4);
    const bk = i => ({ serviceId: 1, start: ok[i].start, name: 'مریم احمدی', phone: PHONE, phoneProof: v.proof });
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk(0) }))[0], 201);
    assert.equal((await s.j('/api/b/leila/bookings', { body: { ...bk(1), name: 'م' } }))[1].error, 'bad_name'); // a failed booking does not use up the proof
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk(1) }))[0], 201);
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk(2) }))[0], 201);
    const [st, e] = await s.j('/api/b/leila/bookings', { body: bk(3) });
    assert.equal(st, 429); assert.equal(e.error, 'proof_used_up');
    assert.equal(s.db.prepare('SELECT bookings FROM phone_proofs').get().bookings, 3);
    assert.doesNotThrow(() => O.checkPhoneProof(s.db, v.proof, PHONE, NOW), 'the proof still works for reading and cancelling');
  } finally { s.close(); }
});

test('N1: public booking is rate limited per IP', async () => {
  const s = await serve({ now: () => NOW, app: { limits: { book: 2 } } });
  try {
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const bk = i => ({ serviceId: 1, start: slots[i].start, name: 'مریم احمدی', phone: PHONE });
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk(0) }))[0], 201);
    assert.equal((await s.j('/api/b/leila/bookings', { body: bk(1) }))[0], 201);
    const [st, e] = await s.j('/api/b/leila/bookings', { body: bk(2) });
    assert.equal(st, 429); assert.equal(e.error, 'too_many_attempts');
  } finally { s.close(); }
});

test('N1: migration adds phone_proofs.bookings once', () => {
  const db = openDb();
  assert.ok(db.prepare('PRAGMA table_info(phone_proofs)').all().some(c => c.name === 'bookings'));
});
