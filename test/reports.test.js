import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';

const NOW = Date.parse('2026-12-02T05:00:00Z'); // Wed 08:30 Tehran

function fakeGateway() {
  let n = 0;
  return { name: 'fake', request: async () => ({ ok: true, authority: 'AU' + (++n), payUrl: 'https://pay.example/' + n }), verify: async () => ({ ok: true, refId: 'R' + n }) };
}

test('payments report: deposits by status, booked revenue series, top + new customers, owner only', async () => {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  db.prepare('UPDATE businesses SET deposit_percent=30').run();
  let now = NOW;
  const app = createApp({ db, gateway: fakeGateway(), now: () => now, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { 'content-type': 'application/json', ...(o?.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o?.body && JSON.stringify(o.body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return [r.status, d]; };
  const auth = id => db.prepare('SELECT authority FROM payments WHERE booking_id=?').get(id).authority;
  try {
    assert.equal((await j('/api/admin/payments'))[0], 401);
    const token = (await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
    assert.equal((await j('/api/admin/payments?days=12', { token }))[0], 400);

    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const book = (slot, phone) => j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slot.start, name: 'مشتری', phone, channel: 'web' } });
    const [, a] = await book(slots[0], '09121111111');           // will pay
    const [, f] = await book(slots[0], '09122222222');           // will fail
    await j(`/pay/callback?Authority=${auth(a.id)}&Status=OK`);
    await j(`/pay/callback?Authority=${auth(f.id)}&Status=NOK`);
    await book(slots[0], '09123333333');                         // left pending
    await j('/api/admin/bookings', { method: 'POST', token, body: { serviceId: 1, start: slots[8].start, name: 'مشتری', phone: '09121111111' } }); // walk-in, same customer

    const deposit = Math.round(650000 * 0.3 / 1000) * 1000;
    let [st, r] = await j('/api/admin/payments?days=7', { token });
    assert.equal(st, 200);
    assert.deepEqual(r.today, { collected: deposit, yesterday: 0 });
    assert.equal(r.revenue.total, 0); // appointments are on Dec 5, outside "last 7 days" ending Dec 2

    now = Date.parse('2026-12-06T08:00:00Z'); // sessions last 12h, so log in again
    const t2 = (await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
    [st, r] = await j('/api/admin/payments?days=30', { token: t2 });
    assert.equal(r.days, 30); assert.equal(r.revenue.series.length, 30); assert.equal(r.to, '2026-12-06');
    assert.deepEqual(r.deposits.paid, { count: 1, amount: deposit });
    assert.deepEqual([r.deposits.failed.count, r.deposits.pending.count, r.deposits.expired.count], [1, 1, 0]);
    assert.equal(r.revenue.total, 1300000); // paid booking + walk-in; failed and pending holds excluded
    assert.equal(r.revenue.series.find(d => d.date === '2026-12-05').revenue, 1300000);
    assert.equal(r.revenue.previous, 0);
    assert.equal(r.recent.length, 1); assert.equal(r.recent[0].refId != null, true);
    assert.equal(r.problems.length, 1); assert.equal(r.problems[0].status, 'failed');
    assert.equal(r.customers.new, 1);
    assert.deepEqual([r.customers.top[0].phone, r.customers.top[0].spend, r.customers.top[0].visits], ['+989121111111', 1300000, 2]);
    assert.equal(r.today.collected, 0);
  } finally { app.server.close(); }
});
