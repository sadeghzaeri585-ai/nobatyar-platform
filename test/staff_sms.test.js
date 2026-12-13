import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { makeKavenegarAdapter } from '../src/channels/kavenegar.js';
import { localToUtcMs } from '../src/time.js';
import { getAvailability, getBusiness, getService } from '../src/availability.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');
test('owner manages staff: create, services + hours drive availability, overlap/validation rejected', async () => {
  const db = openDb(); const b = seedSalon(db); seedOwner(db, b, '09121234567', 'owner-pass-123');
  const app = createApp({ db, now: () => NOW }); await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, { method = 'GET', body, token } = {}) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };
  try {
    const [, { token }] = await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'owner-pass-123' } });
    const hours = [{ weekday: 6, start_min: 600, end_min: 720 }, { weekday: 6, start_min: 840, end_min: 900 }]; // Sat 10-12, 14-15
    const [st, r] = await j('/api/admin/staff', { method: 'POST', token, body: { name: 'نگار', serviceIds: [3], hours } });
    assert.equal(st, 200);
    const list = (await j('/api/admin/staff', { token }))[1]; const ng = list.find(x => x.id === r.id);
    assert.deepEqual(ng.serviceIds, [3]); assert.equal(ng.hours.length, 2);
    const biz = getBusiness(db, 'leila'), color = getService(db, biz.id, 3);
    const slots = getAvailability(db, biz, color, '2026-12-05', r.id, NOW).map(s => s.time);
    // the 120-minute colour service needs a 2h window, so only 10:00 fits inside 10-12 (14-15 is too short)
    assert.deepEqual(slots, ['10:00']);
    // validation
    assert.equal((await j('/api/admin/staff', { method: 'POST', token, body: { name: 'x', serviceIds: [] } }))[0], 400);
    assert.equal((await j('/api/admin/staff', { method: 'POST', token, body: { name: 'علی', serviceIds: [999] } }))[0], 400);
    assert.equal((await j('/api/admin/staff', { method: 'POST', token, body: { name: 'علی', serviceIds: [1], hours: [{ weekday: 1, start_min: 600, end_min: 500 }] } }))[0], 400);
    assert.equal((await j('/api/admin/staff', { method: 'POST', token, body: { name: 'علی', serviceIds: [1], hours: [{ weekday: 1, start_min: 600, end_min: 700 }, { weekday: 1, start_min: 650, end_min: 800 }] } }))[1].error, 'bad_hours');
    // update: deactivate removes from availability
    await j(`/api/admin/staff/${r.id}`, { method: 'POST', token, body: { name: 'نگار', active: false, serviceIds: [3], hours } });
    assert.equal(getAvailability(db, biz, color, '2026-12-05', null, NOW).filter(s => s.staffIds.includes(r.id)).length, 0);
    // other tenant's staff id -> 404
    assert.equal((await j('/api/admin/staff/9999', { method: 'POST', token, body: { name: 'نگار', serviceIds: [] } }))[0], 404);
  } finally { app.server.close(); }
});
test('Kavenegar adapter builds the right request and maps success/failure (mock fetch)', async () => {
  let seen;
  const ok = makeKavenegarAdapter({ apiKey: 'K/EY', sender: '10004346', fetchImpl: async (u, o) => { seen = { u, o }; return { ok: true, json: async () => ({ return: { status: 200 }, entries: [{ messageid: 123 }] }) }; } });
  const r = await ok.send({ to: '+989121234567', body: 'سلام' });
  assert.deepEqual([r.ok, r.id], [true, '123']);
  assert.ok(seen.u.startsWith('https://api.kavenegar.com/v1/K%2FEY/sms/send.json'));
  const p = new URLSearchParams(seen.o.body); assert.equal(p.get('receptor'), '09121234567'); assert.equal(p.get('message'), 'سلام'); assert.equal(p.get('sender'), '10004346');
  const plus = makeKavenegarAdapter({ apiKey: 'k', sender: '+982000660110', fetchImpl: async (u, o) => { seen = { u, o }; return { ok: true, json: async () => ({ return: { status: 200 }, entries: [] }) }; } });
  await plus.send({ to: '09121234567', body: 'x' });
  assert.equal(new URLSearchParams(seen.o.body).get('sender'), '2000660110');
  assert.equal(new URLSearchParams(seen.o.body).get('receptor'), '09121234567');
  const bad = makeKavenegarAdapter({ apiKey: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({ return: { status: 411, message: 'bad receptor' } }) }) });
  assert.equal((await bad.send({ to: '+989121234567', body: 'x' })).ok, false);
  const down = makeKavenegarAdapter({ apiKey: 'k', fetchImpl: async () => { throw new Error('net'); } });
  const dr = await down.send({ to: '+989121234567', body: 'x' });
  assert.equal(dr.ok, false); assert.match(dr.error, /network error: net/);
  assert.throws(() => makeKavenegarAdapter({}));
});

test('Kavenegar failure message includes status code and hint', async () => {
  const a = makeKavenegarAdapter({ apiKey: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({ return: { status: 418, message: 'x' } }) }) });
  const r = await a.send({ to: '+989121234567', body: 'x' });
  assert.equal(r.ok, false); assert.match(r.error, /418/); assert.match(r.error, /اعتبار/);
});
