import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { createApp } from '../src/server.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');
test('HTTP API: services -> availability -> book -> read -> reschedule -> cancel', async () => {
  const db = openDb(); seedSalon(db);
  const app = createApp({ db, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, { ...o, headers: { 'content-type': 'application/json' }, body: o?.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  try {
    assert.equal((await j('/api/health'))[0], 200);
    const [, svcs] = await j('/api/b/leila/services'); assert.equal(svcs.length, 3);
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05'); assert.ok(slots.length > 0);
    const [st, bk] = await j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[0].start, name: 'مریم', phone: '۰۹۱۲۱۱۱۱۱۱۱', channel: 'bale' } });
    assert.equal(st, 201); assert.ok(bk.token && bk.whatsapp.startsWith('https://wa.me/989121234567?text='));
    assert.equal((await j(`/api/bookings/${bk.id}?token=bad`))[0], 403);
    assert.equal((await j(`/api/bookings/${bk.id}?token=${bk.token}`))[1].status, 'confirmed');
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[0].start, name: 'x y', phone: 'bad' } }))[1].error, 'bad_phone');
    const [rs, rb] = await j(`/api/bookings/${bk.id}/reschedule`, { method: 'POST', body: { token: bk.token, start: slots.at(-1).start } }); assert.equal(rs, 200); assert.equal(rb.start, slots.at(-1).start);
    assert.equal((await j(`/api/bookings/${bk.id}/cancel`, { method: 'POST', body: { token: bk.token } }))[1].status, 'cancelled');
    assert.equal((await j('/api/nope'))[0], 404);
    const n = db.prepare('SELECT channel,status FROM notifications').all();
    assert.deepEqual(n.map(x => x.channel), ['bale', 'bale']); // confirmation + cancel via the booking channel
  } finally { app.server.close(); }
});
