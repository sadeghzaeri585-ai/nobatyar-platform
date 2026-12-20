import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');

function gateway({ refunds = true, refundFails = false, refundThrows = false } = {}) {
  const g = { name: 'fake', calls: [], n: 0 };
  g.request = async a => { g.calls.push(['request', a]); return { ok: true, authority: 'AUTH' + (++g.n), payUrl: 'https://pay.example/' + g.n }; };
  g.verify = async a => { g.calls.push(['verify', a]); return { ok: true, refId: 'REF' + g.n }; };
  if (refunds) g.refund = async a => { g.calls.push(['refund', a]); await new Promise(r => setTimeout(r, 20)); if (refundThrows) throw new Error('socket hang up'); return refundFails ? { ok: false, error: 'rejected' } : { ok: true, refId: 'RF' + g.n }; };
  return g;
}
async function boot(g) {
  const db = openDb(); const bid = seedSalon(db);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  createUser(db, { businessId: bid, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  db.prepare('UPDATE businesses SET deposit_percent=30').run();
  const app = createApp({ db, gateway: g, now: () => NOW, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.method || 'GET', redirect: 'manual', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return [r.status, d]; };
  const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
  return { db, j, owner: await login('09121234567'), staff: await login('09127654321'), close: () => app.server.close() };
}
/** A booking whose deposit was paid, then cancelled by the owner. */
async function paidAndCancelled(s, slotIndex = 0) {
  const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
  const [, bk] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[slotIndex].start, name: 'مریم', phone: '09121111111', channel: 'web' } });
  const au = s.db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(bk.id).authority;
  await s.j(`/pay/callback?Authority=${au}&Status=OK`);
  return bk;
}
const cancel = (s, id) => s.j(`/api/admin/bookings/${id}/status`, { method: 'POST', token: s.owner, body: { status: 'cancelled' } });

test('refund: owner refunds the whole deposit of a cancelled booking once; the stored amount goes to the gateway', async () => {
  const g = gateway(), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s);
    const [s0, e0] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(s0, 409); assert.equal(e0.error, 'booking_not_cancelled'); // must be cancelled first
    await cancel(s, bk.id);
    const [st, r] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: { reason: 'مشتری نتوانست بیاید' } });
    assert.equal(st, 200); assert.equal(r.status, 'done'); assert.equal(r.amountToman, bk.depositToman); assert.ok(r.gatewayRef);
    const call = g.calls.find(c => c[0] === 'refund')[1];
    assert.equal(call.amountRial, bk.depositToman * 10);
    const [s2, e2] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(s2, 409); assert.equal(e2.error, 'refund_exists');
    assert.equal(g.calls.filter(c => c[0] === 'refund').length, 1);
    const [, list] = await s.j('/api/admin/refunds', { token: s.owner });
    assert.equal(list.length, 1); assert.equal(list[0].bookingId, bk.id);
  } finally { s.close(); }
});

test('refund: two simultaneous refund clicks call the gateway once', async () => {
  const g = gateway(), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s); await cancel(s, bk.id);
    const res = await Promise.all([1, 2].map(() => s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} })));
    assert.deepEqual(res.map(r => r[0]).sort(), [200, 409]);
    assert.equal(g.calls.filter(c => c[0] === 'refund').length, 1);
  } finally { s.close(); }
});

test('refund: staff cannot refund; another business cannot refund; unpaid booking is not refundable', async () => {
  const g = gateway(), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s); await cancel(s, bk.id);
    const [ss, se] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.staff, body: {} });
    assert.equal(ss, 403); assert.equal(se.error, 'owner_only');
    const other = s.db.prepare("INSERT INTO businesses(slug,name) VALUES('other','Other')").run().lastInsertRowid;
    createUser(s.db, { businessId: other, phone: '09129999999', name: 'دیگری', password: 'pass-12345' });
    const [, lg] = await s.j('/api/auth/login', { method: 'POST', body: { phone: '09129999999', password: 'pass-12345' } });
    const [os, oe] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: lg.token, body: {} });
    assert.equal(os, 404); assert.equal(oe.error, 'booking_not_found');
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, unpaid] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[3].start, name: 'نرگس', phone: '09122222222', channel: 'web' } });
    const au = s.db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(unpaid.id).authority;
    await s.j(`/pay/callback?Authority=${au}&Status=NOK`); // payment failed -> booking released
    const [us, ue] = await s.j(`/api/admin/bookings/${unpaid.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(us, 409); assert.equal(ue.error, 'not_refundable');
    assert.equal(g.calls.filter(c => c[0] === 'refund').length, 0);
  } finally { s.close(); }
});

test('refund: a gateway error leaves nothing recorded so the owner can retry', async () => {
  const g = gateway({ refundFails: true }), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s); await cancel(s, bk.id);
    const [st, e] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(st, 502); assert.equal(e.error, 'refund_failed');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM refunds').get().n, 0);
  } finally { s.close(); }
});

test('refund: a gateway without refund() records a manual refund that the owner marks done', async () => {
  const g = gateway({ refunds: false }), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s); await cancel(s, bk.id);
    const [st, r] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(st, 200); assert.equal(r.status, 'manual');
    const [ds, d] = await s.j(`/api/admin/refunds/${r.id}/done`, { method: 'POST', token: s.owner, body: { gatewayRef: 'ZP-123' } });
    assert.equal(ds, 200); assert.equal(d.status, 'done'); assert.equal(d.gatewayRef, 'ZP-123');
    const [as, ae] = await s.j(`/api/admin/refunds/${r.id}/done`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(as, 409); assert.equal(ae.error, 'bad_transition');
    const [ss] = await s.j(`/api/admin/refunds/${r.id}/done`, { method: 'POST', token: s.staff, body: {} });
    assert.equal(ss, 403);
  } finally { s.close(); }
});

test('refund: an unknown gateway outcome is never retried automatically; it becomes a manual check', async () => {
  const g = gateway({ refundThrows: true }), s = await boot(g);
  try {
    const bk = await paidAndCancelled(s); await cancel(s, bk.id);
    const [st, r] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(st, 200); assert.equal(r.status, 'manual'); assert.match(r.reason, /نامعلوم/);
    const [s2, e2] = await s.j(`/api/admin/bookings/${bk.id}/refund`, { method: 'POST', token: s.owner, body: {} });
    assert.equal(s2, 409); assert.equal(e2.error, 'refund_exists');
    assert.equal(g.calls.filter(c => c[0] === 'refund').length, 1);
  } finally { s.close(); }
});
