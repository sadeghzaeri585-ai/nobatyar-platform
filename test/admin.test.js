import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createUser, hashPassword, verifyPassword } from '../src/auth.js';
import { localToUtcMs } from '../src/time.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');
const iso = (d, m) => new Date(localToUtcMs(d, m, 'Asia/Tehran')).toISOString();

test('password hashing: verifies right, rejects wrong, salts differ', () => {
  const h = hashPassword('correct horse'); assert.ok(verifyPassword('correct horse', h)); assert.ok(!verifyPassword('wrong', h));
  assert.notEqual(h, hashPassword('correct horse')); assert.ok(!h.includes('correct'));
});
async function boot() {
  const db = openDb(); const b1 = seedSalon(db);
  seedOwner(db, b1, '09121234567', 'owner-pass-123');
  // second business to prove tenant isolation
  const b2 = db.prepare("INSERT INTO businesses(slug,name) VALUES('other','کلینیک دیگر')").run().lastInsertRowid;
  createUser(db, { businessId: b2, phone: '09129999999', name: 'دکتر', password: 'other-pass-123' });
  db.prepare("INSERT INTO services(business_id,name,duration_min,price) VALUES(?,?,?,?)").run(b2, 'ویزیت', 30, 500000);
  const app = createApp({ db, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, { method = 'GET', body, token } = {}) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };
  return { db, app, j };
}
test('admin API requires login; wrong password fails; lockout after 5 failures', async () => {
  const { app, j } = await boot();
  try {
    assert.equal((await j('/api/admin/bookings'))[0], 401);
    assert.equal((await j('/api/admin/bookings', { token: 'a'.repeat(64) }))[0], 401);
    for (let i = 0; i < 5; i++) assert.equal((await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'nope' + i } }))[0], 401);
    const [st, r] = await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'owner-pass-123' } });
    assert.equal(st, 429); assert.equal(r.error, 'too_many_attempts');
  } finally { app.server.close(); }
});
test('owner flow: login, list day, create walk-in, change status, edit service; logout kills the session', async () => {
  const { app, j } = await boot();
  try {
    const [, { token }] = await j('/api/auth/login', { method: 'POST', body: { phone: '۰۹۱۲۱۲۳۴۵۶۷', password: 'owner-pass-123' } });
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal((await j('/api/admin/me', { token }))[1].business.slug, 'leila');
    // walk-in booking 20 minutes from "now" would be blocked for customers (60 min notice) but allowed for staff
    const soon = new Date(NOW + 20 * 60000).toISOString();
    const [c1] = await j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: soon, name: 'مشتری', phone: '09125555555' } });
    assert.equal(c1, 400);
    const day = '2026-12-05';
    const [c2, bk] = await j('/api/admin/bookings', { method: 'POST', token, body: { serviceId: 1, start: iso(day, 600), name: 'تلفنی', phone: '09125555555' } });
    assert.equal(c2, 201); assert.equal(bk.channel, 'phone');
    const [, list] = await j(`/api/admin/bookings?date=${day}`, { token });
    assert.equal(list.bookings.length, 1); assert.equal(list.bookings[0].time, '10:00'); assert.equal(list.stats.revenue, 650000);
    assert.equal((await j(`/api/admin/bookings/${bk.id}/status`, { method: 'POST', token, body: { status: 'completed' } }))[1].status, 'completed');
    assert.equal((await j(`/api/admin/bookings/${bk.id}/status`, { method: 'POST', token, body: { status: 'weird' } }))[0], 400);
    assert.equal((await j('/api/admin/services/1', { method: 'POST', token, body: { name: 'کوتاهی مو', duration_min: 50, price: 700000 } }))[0], 200);
    assert.equal((await j('/api/admin/services', { token }))[1][0].price, 700000);
    assert.equal((await j('/api/admin/services', { method: 'POST', token, body: { name: '', duration_min: 0, price: -1 } }))[0], 400);
    assert.equal((await j('/api/auth/logout', { method: 'POST', token }))[0], 200);
    assert.equal((await j('/api/admin/me', { token }))[0], 401);
  } finally { app.server.close(); }
});
test('tenant isolation: owner of business B cannot see or change business A data', async () => {
  const { app, j } = await boot();
  try {
    const [, a] = await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'owner-pass-123' } });
    const [, b] = await j('/api/auth/login', { method: 'POST', body: { phone: '09129999999', password: 'other-pass-123' } });
    const [, bk] = await j('/api/admin/bookings', { method: 'POST', token: a.token, body: { serviceId: 1, start: iso('2026-12-05', 600), name: 'مشتری', phone: '09125555555' } });
    assert.equal((await j('/api/admin/bookings?date=2026-12-05', { token: b.token }))[1].bookings.length, 0);
    assert.equal((await j(`/api/admin/bookings/${bk.id}/status`, { method: 'POST', token: b.token, body: { status: 'cancelled' } }))[0], 404);
    assert.equal((await j('/api/admin/services/1', { method: 'POST', token: b.token, body: { name: 'هک', duration_min: 10, price: 1 } }))[0], 404);
    assert.equal((await j('/api/admin/customers', { token: b.token }))[1].length, 0);
    assert.equal((await j('/api/admin/services', { token: b.token }))[1].length, 1);
    assert.equal((await j('/api/admin/bookings', { method: 'POST', token: b.token, body: { serviceId: 1, start: iso('2026-12-05', 660), name: 'نفوذی', phone: '09126666666' } }))[0], 404); // service 1 belongs to A
  } finally { app.server.close(); }
});
