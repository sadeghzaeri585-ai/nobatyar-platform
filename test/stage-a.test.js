// Stage A: fixes from the PR #1 review (R1–R5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp, configWarnings } from '../src/server.js';
import { makeMockGateway } from '../src/payments/zarinpal.js';
import { logEvent, pruneEvents } from '../src/agents/audit.js';

const NOW = Date.parse('2026-12-02T05:00:00Z'); // Wednesday 08:30 in Tehran
const DAY = '2026-12-03';
const COLOR = 3; // «رنگ مو»: only لیلا does it, so one hold makes the time busy for everyone else
const MIN = 60000;

async function boot({ deposit = 0 } = {}) {
  const db = openDb(); const bid = seedSalon(db);
  db.prepare('UPDATE businesses SET listed=1, lat=35.7, lng=51.4, deposit_percent=? WHERE id=?').run(deposit, bid);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  let now = NOW;
  const baseUrl = 'https://nobatyar.example';
  const app = createApp({ db, now: () => now, baseUrl, gateway: deposit ? makeMockGateway({ baseUrl }) : null });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => {
    const r = await fetch(base + p, { method: o.method || 'GET', redirect: 'manual', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) });
    const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
    return [r.status, d, r];
  };
  let n = 0;
  const call = async (name, args) => (await j('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } } }))[1].result;
  const owner = (await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
  const slots = (await call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
  const at = t => slots.find(s => s.time === t).start;
  const propose = async t => {
    const p = (await call('propose_booking', { slug: 'leila', serviceId: COLOR, start: at(t) })).structuredContent;
    return { ...p, token: new URL(p.confirmUrl).searchParams.get('hold') };
  };
  return { db, app, j, call, owner, at, propose, setNow: v => { now = v; }, close: () => app.server.close() };
}

test('R1: propose_booking is labelled as a level 2 write, not read-only; the read tools stay read-only', async () => {
  const s = await boot();
  try {
    const [, list] = await s.j('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    const hint = Object.fromEntries(list.result.tools.map(t => [t.name, t.annotations.readOnlyHint]));
    assert.deepEqual(hint, { search_businesses: true, get_business: true, get_availability: true, propose_booking: false });
    await s.propose('09:00');
    assert.equal(s.db.prepare("SELECT risk FROM agent_events WHERE tool='propose_booking'").get().risk, 2);
  } finally { s.close(); }
});

test('R2 + R5: the owner sees held times in the day view and is told why a held time cannot be booked by hand', async () => {
  const s = await boot();
  try {
    const p = await s.propose('09:00');
    assert.equal(p.held, true);
    const [, day] = await s.j(`/api/admin/bookings?date=${DAY}`, { token: s.owner });
    assert.equal(day.bookings.length, 0, 'a hold is not a booking');
    assert.equal(day.holds.length, 1);
    assert.deepEqual({ ...day.holds[0] }, { time: '09:00', until: '08:40', untilMs: NOW + 10 * MIN, service: 'رنگ مو', staff: 'لیلا' });
    // manual booking over the held time: same 409 slot_taken as before, now with the reason and when it frees up
    const form = { serviceId: COLOR, start: s.at('09:00'), name: 'زهرا', phone: '09125555555' };
    const [st, err] = await s.j('/api/admin/bookings', { method: 'POST', token: s.owner, body: form });
    assert.equal(st, 409); assert.equal(err.error, 'slot_taken'); assert.equal(err.held, true); assert.equal(err.heldUntilMs, NOW + 10 * MIN);
    // a time taken by a real booking keeps the old answer, without held
    const [okSt] = await s.j('/api/admin/bookings', { method: 'POST', token: s.owner, body: { ...form, start: s.at('13:00') } });
    assert.equal(okSt, 201);
    const [st2, err2] = await s.j('/api/admin/bookings', { method: 'POST', token: s.owner, body: { ...form, start: s.at('13:00'), phone: '09126666666' } });
    assert.equal(st2, 409); assert.equal(err2.error, 'slot_taken'); assert.equal(err2.held, undefined);
    // once the hold expires it is gone from the day view and the owner can book the time
    s.setNow(NOW + 10 * MIN + 1);
    assert.equal((await s.j(`/api/admin/bookings?date=${DAY}`, { token: s.owner }))[1].holds.length, 0);
    assert.equal((await s.j('/api/admin/bookings', { method: 'POST', token: s.owner, body: form }))[0], 201);
  } finally { s.close(); }
});

test('R5: a held time with a deposit: pending payment uses the hold, payment confirms it, an unpaid one frees the time', async () => {
  const s = await boot({ deposit: 30 });
  try {
    const p = await s.propose('09:00');
    const form = { serviceId: COLOR, start: s.at('09:00'), name: 'مریم', phone: '09121111111', holdToken: p.token };
    const [st, bk] = await s.j('/api/b/leila/bookings', { method: 'POST', body: form });
    assert.equal(st, 201, JSON.stringify(bk)); assert.ok(bk.payUrl); assert.equal(bk.payStatus, 'pending');
    assert.equal(s.db.prepare('SELECT booking_id FROM booking_holds').get().booking_id, bk.id, 'the hold is used by the pending booking');
    // nobody else can take the time while the deposit is pending
    assert.equal((await s.j('/api/b/leila/bookings', { method: 'POST', body: { ...form, phone: '09122222222', holdToken: undefined } }))[0], 409);
    const authority = s.db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
    const [cs] = await s.j(`/pay/callback?Authority=${authority}&Status=OK`);
    assert.equal(cs, 302);
    assert.equal(s.db.prepare('SELECT pay_status FROM bookings WHERE id=?').get(bk.id).pay_status, 'paid');

    // second proposal, never paid: after the pending window the booking expires and the time is free; the hold cannot be reused
    const q = await s.propose('13:00');
    const [, bk2] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { ...form, start: s.at('13:00'), phone: '09123333333', holdToken: q.token } });
    assert.ok(bk2.payUrl);
    s.setNow(NOW + 16 * MIN);
    await s.app.runReminders();
    assert.equal(s.db.prepare('SELECT pay_status FROM bookings WHERE id=?').get(bk2.id).pay_status, 'expired');
    const free = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    assert.ok(free.some(x => x.start === s.at('13:00')));
    assert.equal((await s.j(`/api/b/leila/holds/${q.token}`))[0], 404);
  } finally { s.close(); }
});

test('R3: activity-log retention deletes only old rows, in batches, never keeping less than 30 days', () => {
  const db = openDb(); seedSalon(db);
  const DAYMS = 86400000;
  const add = ago => logEvent(db, { businessId: 1, actorType: 'agent', tool: 't', outcome: 'ok', now: NOW - ago * DAYMS });
  for (let i = 0; i < 5; i++) add(200);
  add(60); add(10); add(0);
  assert.equal(pruneEvents(db, NOW, { days: 90, batch: 3 }), 3, 'at most one batch per call');
  assert.equal(pruneEvents(db, NOW, { days: 90, batch: 3 }), 2);
  assert.equal(pruneEvents(db, NOW, { days: 90 }), 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_events').get().n, 3);
  assert.equal(pruneEvents(db, NOW, { days: 1 }), 1, 'a too-short setting is raised to 30 days: only the 60-day row goes');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_events').get().n, 2);
  assert.equal(pruneEvents(db, NOW, { days: 'abc' }), 0, 'a bad setting falls back to 90 days');
});

test('R3: the reminder job prunes the activity log at most every 6 hours', async () => {
  const s = await boot();
  try {
    const old = () => logEvent(s.db, { businessId: 1, actorType: 'agent', tool: 'old', outcome: 'ok', now: NOW - 100 * 86400000 });
    const count = () => s.db.prepare("SELECT COUNT(*) n FROM agent_events WHERE tool='old'").get().n;
    old(); await s.app.runReminders(); assert.equal(count(), 0);
    old(); s.setNow(NOW + 3600_000); await s.app.runReminders(); assert.equal(count(), 1, 'not again within 6 hours');
    s.setNow(NOW + 6 * 3600_000); await s.app.runReminders(); assert.equal(count(), 0);
  } finally { s.close(); }
});

test('R4: REPORT_SALT is checked at start: missing or short gives a warning, a long value none', () => {
  assert.match(configWarnings({ NODE_ENV: 'production' })[0], /REPORT_SALT is not set.*openssl rand -hex 32/);
  assert.equal(configWarnings({}).length, 1);
  assert.match(configWarnings({ REPORT_SALT: 'short' })[0], /shorter than 32/);
  assert.deepEqual(configWarnings({ REPORT_SALT: 'a'.repeat(64), NODE_ENV: 'production' }), []);
});
