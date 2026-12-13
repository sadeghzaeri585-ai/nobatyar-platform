// Search v2 (phase 4): synonyms through the catalog, transparent ranking, free slots from the booking engine (read-only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { search, matchCatalog } from '../src/search.js';
import { backfillBusinessCategories } from '../src/catalog.js';

const NOW = Date.parse('2026-12-02T06:00:00Z'); // Wednesday 09:30 Tehran
const TEHRAN = { lat: 35.7, lng: 51.4 };
const cat = (db, slug) => db.prepare('SELECT id FROM catalog_services WHERE slug=?').get(slug).id;

function addBiz(db, slug, { category = 'dental', lat = 35.7, lng = 51.4, services = [], hours = true, rating = [0, 0] }) {
  const id = Number(db.prepare('INSERT INTO businesses(slug,name,lat,lng,category,listed,rating_count,rating_sum) VALUES(?,?,?,?,?,1,?,?)')
    .run(slug, 'مجموعه ' + slug, lat, lng, category, rating[0], rating[1]).lastInsertRowid);
  const st = Number(db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(id, 'همکار').lastInsertRowid);
  for (const [name, price, link = null] of services) {
    const s = db.prepare('INSERT INTO services(business_id,name,duration_min,price,catalog_service_id) VALUES(?,?,?,?,?)').run(id, name, 30, price, link).lastInsertRowid;
    db.prepare('INSERT INTO staff_services VALUES(?,?)').run(st, s);
  }
  if (hours) for (const wd of [0, 1, 2, 3, 4, 6]) db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(st, wd, 540, 1080);
  return id;
}
function world() {
  const db = openDb();
  addBiz(db, 'linked', { services: [['کاشت', 30_000_000, cat(db, 'dental-implant')], ['جرم‌گیری', 900_000]] });
  addBiz(db, 'named', { lat: 35.75, services: [['ایمپلنت', 25_000_000]] });            // not linked, but named like the catalog service
  addBiz(db, 'salon', { category: 'hair', services: [['کوتاهی', 650_000], ['رنگ ریش', 200_000]] });
  addBiz(db, 'nails', { category: 'nails', lat: 35.9, services: [['کاشت ناخن', 800_000, cat(db, 'nail-extension')]] });
  addBiz(db, 'closed', { lat: 35.71, services: [['ایمپلنت دندان', 0]], hours: false }); // exact name, no price, no working hours
  backfillBusinessCategories(db);
  return db;
}
const run = (db, o) => search(db, new URLSearchParams(o), NOW);
const slugs = r => r.results.map(x => x.slug);

test('matchCatalog: exact name 1, synonym 0.8, partial 0.5; English synonyms work; too short = nothing', () => {
  const db = openDb();
  const top = q => { const m = matchCatalog(db, q)[0]; return m && [m.slug, m.score]; };
  assert.deepEqual(top('ایمپلنت دندان'), ['dental-implant', 1]);
  assert.deepEqual(top('كاشت‌دندان'), ['dental-implant', 0.8], 'Arabic letters and ZWNJ normalised');
  assert.deepEqual(top('implant'), ['dental-implant', 0.8]);
  assert.deepEqual(top('ایمپلنت دندان فوری'), ['dental-implant', 0.5], 'a name inside a longer text');
  assert.deepEqual(matchCatalog(db, 'م'), []);
  assert.deepEqual(matchCatalog(db, 'کاشت دندان').map(m => m.slug), ['dental-implant'], 'no partial «کاشت ناخن» next to a synonym match');
  assert.ok(matchCatalog(db, 'کاشت').some(m => m.slug === 'nail-extension'), 'but «کاشت» alone is a nail synonym');
  db.prepare("UPDATE catalog_services SET active=0 WHERE slug='dental-implant'").run();
  assert.ok(!matchCatalog(db, 'ایمپلنت دندان').some(m => m.slug === 'dental-implant'), 'switched-off catalog service is not matched');
});

test('search: a synonym finds businesses whose service is linked or named like the catalog service; others drop out', () => {
  const db = world();
  const r = run(db, { q: 'کاشت دندان', explain: '1' });
  assert.deepEqual(slugs(r).sort(), ['closed', 'linked', 'named']);
  assert.deepEqual(r.query.matched[0], { slug: 'dental-implant', name: 'ایمپلنت دندان' });
  const byS = Object.fromEntries(r.results.map(x => [x.slug, x]));
  assert.equal(byS.linked.explain.parts.relevance, 0.8, 'linked to the catalog service, matched by synonym');
  assert.equal(byS.named.explain.parts.relevance, 0.56, 'named like the catalog service: 0.7 × 0.8');
  assert.deepEqual(byS.linked.matchedServices, [{ name: 'کاشت', price: 30_000_000, durationMin: 30 }], 'only the matching service is shown');
  assert.deepEqual(slugs(run(db, { q: 'implant' })).sort(), ['closed', 'linked', 'named']);
  assert.deepEqual(slugs(run(db, { q: 'کوتاهی' })), ['salon']);
  assert.deepEqual(slugs(run(db, { q: 'اصلاح' })), [], '«کوتاهی» is not «اصلاح» just because a men\'s synonym contains it');
  assert.deepEqual(slugs(run(db, { q: 'رنگ مو' })), [], '«رنگ ریش» is not «رنگ مو» (the synonym «رنگ» is too short)');
  assert.deepEqual(slugs(run(db, { q: 'مجموعه salon' })), ['salon'], 'business name');
  assert.deepEqual(slugs(run(db, { q: 'ماساژ' })), [], 'a catalog match alone is not enough: the business must offer it');
  assert.deepEqual(slugs(run(db, { q: 'ایمپلنت', category: 'hair-salon' })), [], 'category filter still applies');
  assert.deepEqual(r.sponsored, []);
});

test('search ranking: score parts, Bayesian rating, free slot from the engine, sort orders and paging', () => {
  const db = world();
  const r = run(db, { q: 'ایمپلنت دندان', ...TEHRAN, explain: '1' });
  const byS = Object.fromEntries(r.results.map(x => [x.slug, x]));
  assert.equal(byS.closed.explain.parts.relevance, 1, 'exact service name');
  assert.equal(byS.closed.nextSlot, null, 'no working hours → no free slot');
  assert.equal(byS.closed.explain.parts.availability, 0);
  assert.deepEqual(byS.linked.nextSlot, { date: '2026-12-02', time: '10:30', inDays: 0 }, 'engine rules apply (60-minute minimum notice)');
  assert.equal(byS.linked.explain.parts.availability, 1);
  assert.equal(byS.linked.explain.parts.distance, 1);
  assert.equal(byS.closed.explain.parts.price, 0);
  for (const x of r.results) assert.ok(x.explain.score > 0 && x.explain.score <= 1);
  assert.deepEqual(slugs(r), [...r.results].sort((a, b) => b.explain.score - a.explain.score).map(x => x.slug), 'relevance = score order');
  // A free slot only later in the asked window counts half.
  assert.deepEqual(run(db, { q: 'ایمپلنت', date: '2026-12-04', explain: '1' }).results.find(x => x.slug === 'linked').nextSlot,
    { date: '2026-12-05', time: '09:00', inDays: 3 }, 'Friday has no hours: next is Saturday');
  // Bayesian rating: one 5-star review does not beat twenty 4.6 reviews.
  db.prepare("UPDATE businesses SET rating_count=1, rating_sum=5 WHERE slug='named'").run();
  db.prepare("UPDATE businesses SET rating_count=20, rating_sum=92 WHERE slug='linked'").run();
  assert.deepEqual(slugs(run(db, { q: 'ایمپلنت', sort: 'rating' })).slice(0, 2), ['linked', 'named']);
  assert.deepEqual(slugs(run(db, { q: 'ایمپلنت', sort: 'price' })), ['named', 'linked', 'closed'], 'cheapest matching service first, unpriced last');
  assert.deepEqual(slugs(run(db, { q: 'ایمپلنت', sort: 'distance', ...TEHRAN })), ['linked', 'closed', 'named']);
  const p1 = run(db, { pageSize: 2 }), p2 = run(db, { pageSize: 2, page: 2 }), p3 = run(db, { pageSize: 2, page: 3 });
  assert.deepEqual([p1.total, p1.results.length, p2.results.length, p3.results.length], [5, 2, 2, 1]);
  assert.equal(new Set([...slugs(p1), ...slugs(p2), ...slugs(p3)]).size, 5, 'pages do not overlap');
  assert.equal(run(db, { q: 'ایمپلنت' }).results[0].explain, undefined, 'score details only with explain=1');
  for (const bad of [{ sort: 'random' }, { date: '2026-13-01' }, { page: '0' }, { pageSize: '500' }, { category: 'casino' }, { lat: '35' }])
    assert.throws(() => run(db, bad), e => e.code === 'bad_query', JSON.stringify(bad));
});

test('search never writes: bookings and services are untouched', () => {
  const db = world();
  const snap = () => ['bookings', 'services', 'business_categories', 'reminders'].map(t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n);
  const before = snap();
  run(db, { q: 'ایمپلنت', ...TEHRAN }); run(db, { date: '2026-12-03' });
  assert.deepEqual(snap(), before);
});

test('HTTP: GET /api/search (public, shares the discovery rate limit)', async () => {
  const db = world();
  const app = createApp({ db, limits: { discover: 2 }, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const r = await fetch(base + '/api/search?q=' + encodeURIComponent('کاشت دندان'));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual([body.total, body.page, body.pageSize, body.sponsored], [3, 1, 20, []]);
    assert.equal((await fetch(base + '/api/search?sort=x')).status, 400);
    assert.equal((await fetch(base + '/api/search')).status, 429);
  } finally { app.server.close(); }
});
