import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { createApp } from '../src/server.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');

async function boot() {
  const db = openDb(); seedSalon(db);
  let now = NOW;
  const app = createApp({ db, now: () => now });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, { method = 'GET', body, key } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: body && JSON.stringify(body) });
    return [r.status, await r.json(), r];
  };
  return { db, j, setNow: v => { now = v; }, close: () => app.server.close() };
}
const count = db => db.prepare("SELECT COUNT(*) n FROM bookings WHERE status='confirmed'").get().n;
const slotBody = (slot, phone = '09121111111') => ({ serviceId: 1, start: slot.start, name: 'مریم', phone, channel: 'web' });

test('idempotency: a retry with the same key returns the first booking, never a second one', async () => {
  const { db, j, close } = await boot();
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const body = slotBody(slots[0]);
    const [s1, b1, r1] = await j('/api/b/leila/bookings', { method: 'POST', body, key: 'retry-key-0001' });
    const [s2, b2, r2] = await j('/api/b/leila/bookings', { method: 'POST', body, key: 'retry-key-0001' });
    assert.deepEqual([s1, s2], [201, 201]);
    assert.equal(b2.id, b1.id); assert.equal(b2.token, b1.token);
    assert.equal(r1.headers.get('idempotent-replay'), null); assert.equal(r2.headers.get('idempotent-replay'), 'true');
    assert.equal(count(db), 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(b1.id).n, 1); // one confirmation SMS
  } finally { close(); }
});

test('idempotency: two simultaneous requests with one key create one booking (the slot has two free staff)', async () => {
  const { db, j, close } = await boot();
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const body = slotBody(slots[0]);
    const res = await Promise.all([1, 2].map(() => j('/api/b/leila/bookings', { method: 'POST', body, key: 'double-click-01' })));
    assert.equal(count(db), 1);
    const codes = res.map(([s, d]) => s === 201 ? 'ok' : d.error).sort();
    assert.ok(['idempotency_in_progress,ok', 'ok,ok'].includes(codes.join(',')), codes.join(','));
  } finally { close(); }
});

test('idempotency: without a key the old behaviour stays (two requests can book both staff)', async () => {
  const { db, j, close } = await boot();
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const body = slotBody(slots[0]);
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body }))[0], 201);
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body }))[0], 201);
    assert.equal(count(db), 2);
  } finally { close(); }
});

test('idempotency: same key with a different body is refused; a bad key is refused', async () => {
  const { db, j, close } = await boot();
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[0]), key: 'reuse-key-0001' }))[0], 201);
    const [s, d] = await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[1], '09122222222'), key: 'reuse-key-0001' });
    assert.equal(s, 422); assert.equal(d.error, 'idempotency_key_reused');
    for (const key of ['short', 'has space in it', 'x'.repeat(101)]) {
      const [bs, bd] = await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[2]), key });
      assert.equal(bs, 400); assert.equal(bd.error, 'bad_idempotency_key');
    }
    assert.equal(count(db), 1);
  } finally { close(); }
});

test('idempotency: a failed attempt frees the key; keys expire after 24 hours', async () => {
  const { db, j, setNow, close } = await boot();
  try {
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [s1, d1] = await j('/api/b/leila/bookings', { method: 'POST', body: { ...slotBody(slots[0]), name: '' }, key: 'fail-then-ok-1' });
    assert.equal(s1, 400); assert.equal(d1.error, 'bad_name');
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[0]), key: 'fail-then-ok-1' }))[0], 201);
    setNow(NOW + 25 * 3_600_000);
    const [, later] = await j('/api/b/leila/availability?service=1&date=2026-12-06');
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(later[0], '09123333333'), key: 'fail-then-ok-1' }))[0], 201);
    assert.equal(count(db), 2);
  } finally { close(); }
});

test('idempotency: keys are per business', async () => {
  const { db, j, close } = await boot();
  try {
    const other = db.prepare("INSERT INTO businesses(slug,name) VALUES('other','Other')").run().lastInsertRowid;
    db.prepare("INSERT INTO idempotency_keys(business_id,key,request_hash,state,http_status,response,created_ms) VALUES(?,?,?,?,?,?,?)")
      .run(other, 'shared-key-0001', 'x', 'done', 201, '{"id":999}', NOW);
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [s, d] = await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[0]), key: 'shared-key-0001' });
    assert.equal(s, 201); assert.notEqual(d.id, 999);
  } finally { close(); }
});

test('idempotency: a request left pending by a crash does not block the key for long', async () => {
  const { db, j, setNow, close } = await boot();
  try {
    const bid = db.prepare("SELECT id FROM businesses WHERE slug='leila'").get().id;
    db.prepare("INSERT INTO idempotency_keys(business_id,key,request_hash,state,created_ms) VALUES(?,?,?,'pending',?)").run(bid, 'crashed-key-01', 'x', NOW);
    const [, slots] = await j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [s1, e1] = await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[0]), key: 'crashed-key-01' });
    assert.equal(s1, 422, JSON.stringify(e1)); // still fresh: treated as the same key in use (different body hash here)
    setNow(NOW + 3 * 60_000);
    assert.equal((await j('/api/b/leila/bookings', { method: 'POST', body: slotBody(slots[0]), key: 'crashed-key-01' }))[0], 201);
  } finally { close(); }
});
