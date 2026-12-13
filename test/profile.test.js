import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { businessHours, openState, cleanProfile } from '../src/profile.js';

test('opening hours merge staff intervals; open-now and next opening use business time', () => {
  const db = openDb(); const bid = seedSalon(db);
  db.prepare('INSERT INTO working_hours VALUES(1,1,600,1260)').run(); // Leila Monday 10:00-21:00 overlaps 09:00-18:00
  db.prepare('INSERT INTO working_hours VALUES(2,1,1290,1320)').run(); // Sara Monday 21:30-22:00 (separate)
  const h = businessHours(db, bid);
  assert.deepEqual(h[1].intervals, [{ start: 540, end: 1260 }, { start: 1290, end: 1320 }]);
  assert.deepEqual(h[5].intervals, []); // Friday off
  const tz = 'Asia/Tehran';
  assert.deepEqual(openState(h, tz, Date.parse('2026-12-02T10:00:00Z')), { open: true, until: 1080 });            // Wed 13:30
  assert.deepEqual(openState(h, tz, Date.parse('2026-12-02T05:00:00Z')).next, { weekday: 3, start: 540, inDays: 0 }); // Wed 08:30
  assert.deepEqual(openState(h, tz, Date.parse('2026-12-04T08:00:00Z')).next, { weekday: 6, start: 540, inDays: 1 }); // Fri -> Sat
  db.prepare('UPDATE staff SET active=0').run();
  assert.deepEqual(openState(businessHours(db, bid), tz, Date.now()), { open: false, next: null });
});

test('profile fields: validated, saved by the owner, shown on the public info API', async () => {
  assert.deepEqual(cleanProfile({ phone: '۰۲۱-۸۸۸۸ ۱۲۳۴', city: ' تهران ' }), { phone: '021-8888 1234', city: 'تهران' });
  assert.throws(() => cleanProfile({ phone: 'call me' }), /phone/);
  assert.throws(() => cleanProfile({ about: 'x'.repeat(601) }), /about/);
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  const app = createApp({ db, now: () => Date.parse('2026-12-02T10:00:00Z') });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  try {
    const token = (await j('/api/auth/login', { body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
    assert.equal((await j('/api/admin/settings', { token, body: {} }))[0], 400);
    assert.equal((await j('/api/admin/settings', { token, body: { phone: '<script>' } }))[0], 400);
    const [s, saved] = await j('/api/admin/settings', { token, body: { about: 'سالن تخصصی رنگ و کوتاهی', address: 'خیابان ولیعصر، پلاک ۱۲', city: 'تهران', phone: '02188881234' } });
    assert.equal(s, 200); assert.equal(saved.city, 'تهران'); assert.equal(saved.depositPercent, undefined);
    assert.equal(db.prepare('SELECT deposit_percent FROM businesses').get().deposit_percent, 0); // untouched
    const [, info] = await j('/api/b/leila/info');
    assert.deepEqual([info.address, info.city, info.phone, info.about], ['خیابان ولیعصر، پلاک ۱۲', 'تهران', '02188881234', 'سالن تخصصی رنگ و کوتاهی']);
    assert.deepEqual(info.openNow, { open: true, until: 1080 });
    assert.equal(info.hours.length, 7); assert.equal(info.cancelCutoffMin, 120);
    assert.deepEqual(info.staff.map(x => [x.name, x.serviceIds.length]), [['لیلا', 2], ['سارا', 2]]);
    assert.equal(info.depositPercent, 0); // no gateway => never advertise a deposit
    assert.equal((await j('/api/admin/me', { token }))[1].business.address, 'خیابان ولیعصر، پلاک ۱۲');
  } finally { app.server.close(); }
});
