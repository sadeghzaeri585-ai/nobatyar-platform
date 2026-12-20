import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { safeDetail } from '../src/agents/audit.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');

function gateway() {
  const g = { name: 'fake', calls: [], n: 0 };
  g.request = async () => ({ ok: true, authority: 'AUTH' + (++g.n), payUrl: 'https://pay.example/' + g.n });
  g.verify = async () => ({ ok: true, refId: 'REF' + g.n });
  g.refund = async a => { g.calls.push(a); await new Promise(r => setTimeout(r, 20)); return { ok: true, refId: 'RF' + g.calls.length }; };
  return g;
}
async function boot() {
  const g = gateway(), db = openDb(), bid = seedSalon(db);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  createUser(db, { businessId: bid, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  const other = db.prepare("INSERT INTO businesses(slug,name) VALUES('other','Other')").run().lastInsertRowid;
  createUser(db, { businessId: other, phone: '09129999999', name: 'دیگری', password: 'pass-12345' });
  db.prepare("UPDATE businesses SET deposit_percent=30 WHERE id=?").run(bid);
  let now = NOW;
  const app = createApp({ db, gateway: g, now: () => now, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.method || 'GET', redirect: 'manual', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return [r.status, d]; };
  const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
  return { db, g, app, j, bid, setNow: v => { now = v; }, owner: await login('09121234567'), staff: await login('09127654321'), otherOwner: await login('09129999999'), close: () => app.server.close() };
}
async function paidBooking(s, i = 0, cancel = true) {
  const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
  const [, bk] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[i].start, name: 'مریم', phone: '09121111111', channel: 'web' } });
  const au = s.db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
  await s.j(`/pay/callback?Authority=${au}&Status=OK`);
  if (cancel) await s.j(`/api/admin/bookings/${bk.id}/status`, { method: 'POST', token: s.owner, body: { status: 'cancelled' } });
  return bk;
}
const ask = (s, bookingId, extra = {}) => s.app.approvals.request({ businessId: s.bid, action: 'refund_deposit', args: { bookingId, reason: 'درخواست مشتری' }, requestedBy: 'agent:reception', actorType: 'agent', now: NOW, ...extra });

test('approvals: an agent request waits for the owner; approve runs the refund exactly once', async () => {
  const s = await boot();
  try {
    const bk = await paidBooking(s);
    const a = ask(s, bk.id);
    assert.equal(a.status, 'pending'); assert.match(a.summary, /بازپرداخت/);
    assert.equal(s.g.calls.length, 0); // nothing happens before the owner decides
    const [ls, list] = await s.j('/api/admin/approvals', { token: s.owner });
    assert.equal(ls, 200); assert.equal(list.length, 1); assert.equal(list[0].id, a.id);
    const res = await Promise.all([1, 2].map(() => s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token: s.owner, body: { decision: 'approve' } })));
    assert.deepEqual(res.map(r => r[0]).sort(), [200, 409]);
    const ok = res.find(r => r[0] === 200)[1];
    assert.equal(ok.status, 'approved'); assert.equal(ok.result.status, 'done'); assert.equal(ok.result.bookingId, bk.id);
    assert.equal(s.g.calls.length, 1);
    assert.equal((await s.j('/api/admin/approvals', { token: s.owner }))[1].length, 0);
    const [, act] = await s.j('/api/admin/activity', { token: s.owner });
    const outcomes = act.events.filter(e => e.approvalId === a.id).map(e => e.outcome).sort();
    assert.deepEqual(outcomes, ['approved', 'ok', 'pending_approval']);
  } finally { s.close(); }
});

test('approvals: reject does nothing; a failing action is marked failed with its error', async () => {
  const s = await boot();
  try {
    const bk = await paidBooking(s);
    const a = ask(s, bk.id);
    const [, r] = await s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token: s.owner, body: { decision: 'reject' } });
    assert.equal(r.status, 'rejected'); assert.equal(s.g.calls.length, 0);
    const live = await paidBooking(s, 1, false); // still confirmed: refund must fail
    const b = ask(s, live.id);
    const [st, f] = await s.j(`/api/admin/approvals/${b.id}/decide`, { method: 'POST', token: s.owner, body: { decision: 'approve' } });
    assert.equal(st, 200); assert.equal(f.status, 'failed'); assert.equal(f.result.error, 'booking_not_cancelled');
    assert.equal(s.g.calls.length, 0);
    const [bs, be] = await s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token: s.owner, body: { decision: 'maybe' } });
    assert.equal(bs, 400); assert.equal(be.error, 'bad_decision');
  } finally { s.close(); }
});

test('approvals: requests expire after 72 hours', async () => {
  const s = await boot();
  try {
    const bk = await paidBooking(s);
    const a = ask(s, bk.id);
    s.setNow(NOW + 73 * 3_600_000);
    const token = (await s.j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } }))[1].token; // sessions last 12 h
    const [st, e] = await s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token, body: { decision: 'approve' } });
    assert.equal(st, 409); assert.equal(e.error, 'approval_not_pending');
    assert.equal((await s.j('/api/admin/approvals?status=expired', { token }))[1].length, 1);
    assert.equal(s.g.calls.length, 0);
  } finally { s.close(); }
});

test('approvals: only registered actions with valid args; staff and other businesses are kept out', async () => {
  const s = await boot();
  try {
    assert.throws(() => s.app.approvals.request({ businessId: s.bid, action: 'transfer_money', args: {}, requestedBy: 'x', actorType: 'agent', now: NOW }), e => e.code === 'unknown_action');
    assert.throws(() => ask(s, 'abc'), e => e.code === 'bad_args');
    const bk = await paidBooking(s);
    const a = ask(s, bk.id);
    assert.equal((await s.j('/api/admin/approvals', { token: s.staff }))[0], 403);
    assert.equal((await s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token: s.staff, body: { decision: 'approve' } }))[0], 403);
    assert.equal((await s.j('/api/admin/approvals', { token: s.otherOwner }))[1].length, 0);
    const [os, oe] = await s.j(`/api/admin/approvals/${a.id}/decide`, { method: 'POST', token: s.otherOwner, body: { decision: 'approve' } });
    assert.equal(os, 404); assert.equal(oe.error, 'approval_not_found');
    assert.equal((await s.j('/api/admin/activity', { token: s.staff }))[0], 403);
    assert.equal((await s.j('/api/admin/activity', { token: s.otherOwner }))[1].events.length, 0);
    assert.equal(s.g.calls.length, 0);
  } finally { s.close(); }
});

test('activity: the owner refund is logged and the day list shows the refund status', async () => {
  const s = await boot();
  try {
    const bk = await paidBooking(s);
    await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    const [, act] = await s.j('/api/admin/activity', { token: s.owner });
    const ev = act.events.find(e => e.tool === 'refund_deposit');
    assert.equal(ev.actorType, 'owner'); assert.equal(ev.outcome, 'ok'); assert.equal(ev.risk, 3);
    const [, dayList] = await s.j('/api/admin/bookings?date=2026-12-05', { token: s.owner });
    assert.equal(dayList.bookings.find(b => b.id === bk.id).refund_status, 'done');
  } finally { s.close(); }
});

test('activity: details never keep tokens, proofs or full phone numbers', () => {
  const d = JSON.parse(safeDetail({ phone: '+989121234567', token: 'abc', phoneProof: 'p', nested: { apiKey: 'k', bookingId: 5 } }));
  assert.equal(d.phone, '+989***567'); assert.equal(d.token, undefined); assert.equal(d.phoneProof, undefined);
  assert.deepEqual(d.nested, { bookingId: 5 });
});
