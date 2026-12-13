import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp, mapConfigFromEnv } from '../src/server.js';
import { discover, distanceKm } from '../src/discover.js';
import { cleanProfile, publicProfile } from '../src/profile.js';

const TEHRAN = { lat: 35.6997, lng: 51.338 };
const NOW = Date.parse('2026-12-02T10:00:00Z'); // Wednesday 13:30 Tehran

function addBiz(db, slug, name, { lat, lng, category = '', listed = 1, services = [['کوتاهی', 30, 500000]] }) {
  const id = Number(db.prepare('INSERT INTO businesses(slug,name,lat,lng,category,listed) VALUES(?,?,?,?,?,?)').run(slug, name, lat, lng, category, listed).lastInsertRowid);
  const st = Number(db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(id, 'همکار').lastInsertRowid);
  for (const [n, d, p, active = 1] of services) {
    const s = db.prepare('INSERT INTO services(business_id,name,duration_min,price,active) VALUES(?,?,?,?,?)').run(id, n, d, p, active).lastInsertRowid;
    db.prepare('INSERT INTO staff_services VALUES(?,?)').run(st, s);
  }
  for (const wd of [0, 1, 2, 3, 4, 6]) db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(st, wd, 540, 1080);
  return id;
}
function world() {
  const db = openDb(); const leila = seedSalon(db);
  db.prepare("UPDATE businesses SET lat=35.7575, lng=51.4098, category='hair', listed=1, city='تهران' WHERE id=?").run(leila);
  addBiz(db, 'nil', 'ناخن نیل', { lat: 35.7, lng: 51.34, category: 'nails', services: [['مانیکور ژل', 60, 400000]] });
  addBiz(db, 'derma', 'کلینیک درما', { lat: 35.7219, lng: 51.3347, category: 'clinic', services: [['پاکسازی پوست', 60, 900000]] });
  addBiz(db, 'hidden', 'سالن پنهان', { lat: 35.6998, lng: 51.3381, listed: 0 });
  addBiz(db, 'far', 'آرایشگاه اصفهان', { lat: 32.6546, lng: 51.668, category: 'hair' });
  addBiz(db, 'empty', 'بی‌خدمت', { lat: 35.6999, lng: 51.3382, services: [['قدیمی', 30, 1, 0]] });
  return { db, leila };
}
const q = o => new URLSearchParams(o);
const slugs = r => r.results.map(x => x.slug);

test('discover: radius around a point, nearest first; unlisted and service-less businesses never appear', () => {
  const { db } = world();
  const r = discover(db, q({ lat: TEHRAN.lat, lng: TEHRAN.lng }), NOW);
  assert.deepEqual(slugs(r), ['nil', 'derma', 'leila']);
  assert.ok(r.results[0].distanceKm < 1 && r.results[2].distanceKm > 8);
  const leila = r.results[2];
  assert.equal(leila.minPrice, 650000);
  assert.deepEqual(leila.services, ['کوتاهی مو', 'مانیکور', 'رنگ مو']);
  assert.deepEqual(leila.openNow, { open: true, until: 1080 });
  assert.equal(leila.address, ''); assert.equal(leila.category, 'hair');
  assert.deepEqual(slugs(discover(db, q({ ...TEHRAN, radius: 1 }), NOW)), ['nil']);
  assert.ok(Math.abs(distanceKm(35.6997, 51.338, 32.6546, 51.668) - 339) < 5); // Tehran -> Isfahan
});

test('discover: category, text search (escaped), map bounds and no-location listing', () => {
  const { db } = world();
  assert.deepEqual(slugs(discover(db, q({ ...TEHRAN, category: 'hair' }), NOW)), ['leila']);
  assert.deepEqual(slugs(discover(db, q({ q: 'ژل' }), NOW)), ['nil']);       // service name
  assert.deepEqual(slugs(discover(db, q({ q: 'لیلا' }), NOW)), ['leila']);   // business name
  assert.deepEqual(slugs(discover(db, q({ q: '%' }), NOW)), []);             // LIKE wildcards are literal
  const isf = discover(db, q({ bbox: '51.5,32.5,51.8,32.8' }), NOW);
  assert.deepEqual(slugs(isf), ['far']); assert.equal(isf.results[0].distanceKm, null);
  const all = discover(db, q({}), NOW);
  assert.equal(all.total, 4); assert.equal(all.center, null);
  for (const bad of [{ lat: 35 }, { bbox: '1,2,3' }, { bbox: '5,1,4,2' }, { category: 'casino' }, { lat: 95, lng: 1 }, { lat: 'x', lng: 1 }])
    assert.throws(() => discover(db, q(bad), NOW), e => e.code === 'bad_query', JSON.stringify(bad));
});

test('location fields: validated; listing requires a location; map config from env', () => {
  assert.deepEqual(cleanProfile({ lat: '35.7000001', lng: 51.34, category: 'nails', listed: true }), { category: 'nails', listed: 1, lat: 35.7, lng: 51.34 });
  assert.deepEqual(cleanProfile({ lat: '', lng: null }), { lat: null, lng: null });
  for (const bad of [{ lat: 35 }, { lat: 35, lng: 200 }, { category: 'x' }, { listed: 'yes' }])
    assert.throws(() => cleanProfile(bad), /bad|lat|category|listed/i, JSON.stringify(bad));
  assert.deepEqual(mapConfigFromEnv({}), { provider: 'osm' });
  const n = mapConfigFromEnv({ NESHAN_MAP_KEY: 'web.test' });
  assert.equal(n.provider, 'neshan'); assert.equal(n.key, 'web.test'); assert.ok(n.js.endsWith('.js') && n.css.endsWith('.css'));
});

test('privacy and search hardening: unlisted coordinates hidden, visitor position rounded, Persian spelling variants match', () => {
  const { db, leila } = world();
  db.prepare('UPDATE businesses SET listed=0 WHERE id=?').run(leila);
  const p = publicProfile(db, db.prepare('SELECT * FROM businesses WHERE id=?').get(leila), { paymentsOn: false, now: NOW });
  assert.deepEqual([p.lat, p.lng], [null, null]); // home-based business, not listed: location stays private
  db.prepare('UPDATE businesses SET listed=1 WHERE id=?').run(leila);
  assert.deepEqual(discover(db, q({ lat: '35.699712345', lng: '51.338049' }), NOW).center, { lat: 35.7, lng: 51.338 });
  for (const v of ['كوتاهي', 'کوتاهیمو', 'کوتاهی‌ مو', 'سالن لیلا', 'سالنليلا', 'ژِل']) assert.ok(slugs(discover(db, q({ q: v }), NOW)).length > 0, v);
  assert.deepEqual(slugs(discover(db, q({ q: 'ليلا' }), NOW)), ['leila']); // Arabic yeh typed, Persian yeh stored
});

test('discover is rate-limited per IP', async () => {
  const db = openDb(); seedSalon(db);
  const app = createApp({ db, now: () => NOW, limits: { discover: 2 } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await fetch(base + '/api/discover')).status);
    assert.deepEqual(codes, [200, 200, 429]);
  } finally { app.server.close(); }
});

test('discover over HTTP + owner lists the business from the panel settings', async () => {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  const app = createApp({ db, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  try {
    for (const p of ['/', '/near']) { const r = await fetch(base + p); assert.equal(r.status, 200, p); assert.match(r.headers.get('content-type'), /text\/html/); }
    assert.equal((await fetch(base + '/assets/map.js')).status, 200);
    assert.deepEqual((await j('/api/map-config'))[1], { provider: 'osm' });
    assert.equal((await j('/api/discover?lat=1'))[0], 400);
    assert.equal((await j('/api/discover'))[1].total, 0); // not listed yet
    const token = (await j('/api/auth/login', { body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
    const [s1, e1] = await j('/api/admin/settings', { token, body: { listed: true, category: 'hair' } });
    assert.equal(s1, 400); assert.equal(e1.error, 'bad_profile');
    assert.equal(db.prepare('SELECT listed, category FROM businesses').get().category, null); // rolled back
    const [s2, saved] = await j('/api/admin/settings', { token, body: { listed: true, category: 'hair', lat: 35.7575, lng: 51.4098 } });
    assert.equal(s2, 200); assert.equal(saved.listed, 1);
    const [, found] = await j(`/api/discover?lat=${TEHRAN.lat}&lng=${TEHRAN.lng}&category=hair`);
    assert.deepEqual(found.results.map(x => x.slug), ['leila']);
    const [, me] = await j('/api/admin/me', { token });
    assert.deepEqual([me.business.lat, me.business.lng, me.business.category, me.business.listed], [35.7575, 51.4098, 'hair', 1]);
    assert.equal((await j('/api/b/leila/info'))[1].lat, 35.7575);
    assert.equal((await j('/api/admin/settings', { token, body: { lat: '', lng: '' } }))[0], 400); // can't drop the location while listed
  } finally { app.server.close(); }
});
