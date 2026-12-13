// Smart/voice search (phase 5): one sentence → search parameters, with one clarifying question when something is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { understandSearch } from '../src/understand.js';
import { search } from '../src/search.js';
import { backfillBusinessCategories } from '../src/catalog.js';

const NOW = Date.parse('2026-12-02T06:00:00Z'); // Wednesday 09:30 Tehran
const TOMORROW = '2026-12-03';
const cat = (db, slug) => db.prepare('SELECT id FROM catalog_services WHERE slug=?').get(slug).id;

function addBiz(db, slug, { category, city, lat = 35.7, lng = 51.4, services }) {
  const id = Number(db.prepare('INSERT INTO businesses(slug,name,city,lat,lng,category,listed) VALUES(?,?,?,?,?,?,1)').run(slug, 'مجموعه ' + slug, city, lat, lng, category).lastInsertRowid);
  const st = Number(db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(id, 'همکار').lastInsertRowid);
  for (const [name, price, link = null] of services) {
    const s = db.prepare('INSERT INTO services(business_id,name,duration_min,price,catalog_service_id) VALUES(?,?,?,?,?)').run(id, name, 30, price, link).lastInsertRowid;
    db.prepare('INSERT INTO staff_services VALUES(?,?)').run(st, s);
  }
  for (const wd of [0, 1, 2, 3, 4, 6]) db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(st, wd, 540, 1260); // 09:00–21:00
  return id;
}
function world() {
  const db = openDb();
  addBiz(db, 'dent-teh', { category: 'dental', city: 'تهران', services: [['ایمپلنت', 25_000_000, cat(db, 'dental-implant')]] });
  addBiz(db, 'dent-lam', { category: 'dental', city: 'لامرد', lat: 27.33, lng: 53.18, services: [['کاشت دندان', 20_000_000]] });
  addBiz(db, 'salon', { category: 'hair', city: 'تهران', services: [['کوتاهی مو', 650_000, cat(db, 'haircut')], ['لاک ژل', 400_000, cat(db, 'gel-polish')]] });
  backfillBusinessCategories(db);
  return db;
}
const u = (db, text, extra = {}) => understandSearch(db, { text, ...extra }, NOW);

test('understand: the Blueprint sentences, in Persian (spoken style) and in English, give the same search', () => {
  const db = world();
  for (const text of ['فردا یه دندون‌پزشک نزدیکم برای ایمپلنت', 'Find a dentist near me for dental implants tomorrow']) {
    const r = u(db, text);
    assert.equal(r.understood.service.slug, 'dental-implant', text);
    assert.equal(r.understood.category.slug, 'dental', text);
    assert.equal(r.understood.date, TOMORROW, text);
    assert.equal(r.understood.near, true, text);
    assert.deepEqual(r.understood.words, [], 'every word was read');
    assert.deepEqual(r.search, { q: 'ایمپلنت دندان', category: '', city: '', date: TOMORROW, from: '', to: '', near: true });
    assert.equal(r.clarify, null, 'nothing to ask: service, day and place are known');
    assert.ok(r.confidence >= 0.8);
  }
  assert.equal(u(db, 'Find a dentist near me').lang, 'en');
  assert.equal(u(db, 'دندانپزشک').lang, 'fa');
});

test('understand: time, city, endings and the longest phrase', () => {
  const db = world();
  const fa = u(db, 'فردا بعد از ساعت ۵ کوتاهی مو در تهران');
  assert.deepEqual([fa.search.q, fa.search.date, fa.search.from, fa.search.to, fa.search.city], ['کوتاهی مو', TOMORROW, '17:00', '', 'تهران']);
  assert.equal(fa.clarify, null, 'the city answers «where?»');
  const en = u(db, 'haircut tomorrow after 5pm');
  assert.deepEqual([en.search.q, en.search.date, en.search.from], ['کوتاهی مو', TOMORROW, '17:00']);
  assert.deepEqual([u(db, 'مانیکور عصر').search.from, u(db, 'مانیکور عصر').search.to], ['15:00', '19:00'], 'a part of the day is a window');
  assert.deepEqual([u(db, 'مانیکور ساعت ۴ عصر').search.from, u(db, 'مانیکور ساعت ۴ عصر').search.to], ['16:00', '17:00'], 'an hour = that hour');
  assert.equal(u(db, 'ایمپلنتم').understood.service.slug, 'dental-implant', 'a Persian ending on the word');
  assert.equal(u(db, 'رنگ ریش').understood.service.slug, 'beard-coloring', '«رنگ ریش» is not «رنگ» (hair colour)');
  assert.equal(u(db, 'کاشت ناخن').understood.service.slug, 'nail-extension', 'the two-word name wins over «ناخن»');
  assert.equal(u(db, 'دامپزشک').understood.category.slug, 'veterinary', 'a place word picks a category');
  const odd = u(db, 'دندانپزشک برای مانیکور');
  assert.equal(odd.understood.service.slug, 'manicure');
  assert.equal(odd.search.category, '', 'a place word that does not fit the service is dropped');
  const name = u(db, 'سالن لیلا');
  assert.deepEqual([name.search.q, name.understood.service, name.clarify], ['سالن لیلا', null, null], 'unknown words are searched as a name');
});

test('understand: one clarifying question with ready-made options', () => {
  const db = world();
  const which = u(db, 'ژل');
  assert.equal(which.clarify.field, 'service', 'gel polish or filler?');
  assert.deepEqual(which.clarify.options.map(o => o.set.q).sort(), ['تزریق ژل (فیلر)', 'لاک ژل'].sort());
  assert.ok(which.confidence <= 0.5);
  const where = u(db, 'ایمپلنت دندان');
  assert.equal(where.clarify.field, 'location');
  assert.equal(where.clarify.question, 'کجا دنبال «ایمپلنت دندان» بگردم؟');
  assert.deepEqual(where.clarify.options.map(o => o.label), ['نزدیک من', 'تهران', 'لامرد', 'همه‌جا'], 'cities that have businesses, busiest first');
  assert.deepEqual(where.clarify.options[0].set, { near: true });
  assert.deepEqual(u(db, 'کوتاهی مو').clarify.options.map(o => o.label), ['نزدیک من', 'تهران', 'همه‌جا'], 'no «لامرد»: no hair salon there');
  assert.equal(u(db, 'ایمپلنت دندان', { near: true }).clarify, null, 'the page already has the position');
  assert.equal(u(db, 'implant', { lang: 'en' }).clarify.question, 'Where should I look for Dental Implant?');
  const what = u(db, 'فردا عصر');
  assert.equal(what.clarify.field, 'service');
  assert.deepEqual(what.clarify.options.slice(0, 3).map(o => o.set.category), ['beauty', 'dental', 'medical'], 'categories with businesses first, then the usual order');
  assert.deepEqual([what.search.date, what.search.from, what.search.to], [TOMORROW, '15:00', '19:00'], 'what was understood is kept');
  for (const bad of [{}, { text: '' }, { text: 5 }, null]) assert.throws(() => understandSearch(db, bad, NOW), e => e.code === 'bad_query');
});

test('understood parameters work in /api/search: city filter and the free-slot time window', () => {
  const db = world();
  const run = o => search(db, new URLSearchParams(o), NOW);
  assert.deepEqual(run({ q: 'ایمپلنت دندان', city: 'لامرد' }).results.map(r => r.slug), ['dent-lam']);
  assert.deepEqual(run({ q: 'ایمپلنت دندان', city: 'لامِرد ' }).results.map(r => r.slug), ['dent-lam'], 'spelling variants of the city');
  assert.equal(run({ q: 'ایمپلنت دندان', city: 'لامرد' }).filter.city, 'لامرد');
  const slot = o => run({ q: 'ایمپلنت', ...o }).results.find(r => r.slug === 'dent-teh').nextSlot;
  assert.deepEqual(slot({}), { date: '2026-12-02', time: '10:30', inDays: 0 });
  assert.deepEqual(slot({ from: '17:00' }), { date: '2026-12-02', time: '17:00', inDays: 0 });
  assert.deepEqual(slot({ date: TOMORROW, from: '15:00', to: '19:00' }), { date: TOMORROW, time: '15:00', inDays: 1 });
  assert.equal(slot({ from: '21:00' }), null, 'closed in that window for days');
  for (const bad of [{ from: '7:00' }, { from: '25:00' }, { from: '18:00', to: '17:00' }, { to: '12:60' }])
    assert.throws(() => run(bad), e => e.code === 'bad_query', JSON.stringify(bad));
});

test('HTTP: POST /api/search/understand (public, nothing written, shares the discovery rate limit)', async () => {
  const db = world();
  const app = createApp({ db, limits: { discover: 3 }, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = body => fetch(base + '/api/search/understand', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const count = () => ['bookings', 'services', 'customers'].map(t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n);
  const before = count();
  try {
    const r = await post({ text: 'فردا ایمپلنت در لامرد' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual([body.search.q, body.search.city, body.search.date], ['ایمپلنت دندان', 'لامرد', TOMORROW]);
    assert.equal((await post({ text: '' })).status, 400);
    assert.equal((await fetch(base + '/api/search?q=x')).status, 200);
    assert.equal((await post({ text: 'ایمپلنت' })).status, 429, 'understand and search share one limit');
    assert.deepEqual(count(), before);
  } finally { app.server.close(); }
});
