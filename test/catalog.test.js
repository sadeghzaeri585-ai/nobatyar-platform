// Marketplace taxonomy (phase 1): tables, starting data, link from the old category codes, public tree API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { openDb, SCHEMA } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { CATEGORIES } from '../src/profile.js';
import { CATALOG } from '../src/catalog-seed.js';
import { categoryTree, seedCatalog, backfillBusinessCategories } from '../src/catalog.js';
import { adminSaveSettings } from '../src/admin.js';
import { discover } from '../src/discover.js';

const count = (db, t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
const primaryOf = (db, bid) => db.prepare(`SELECT c.slug FROM business_categories bc JOIN categories c ON c.id=bc.category_id
  WHERE bc.business_id=? AND bc.is_primary=1`).all(bid).map(r => r.slug);

test('catalog: 9 main categories, unique slugs, every old category code mapped to an active subcategory', () => {
  const db = openDb();
  const mains = db.prepare('SELECT slug FROM categories WHERE parent_id IS NULL ORDER BY sort_order').all().map(r => r.slug);
  assert.deepEqual(mains, ['beauty', 'medical', 'dental', 'wellness', 'rehab', 'fitness', 'veterinary', 'professional', 'other']);
  const slugs = CATALOG.flatMap(([s, , , , , subs]) => [s, ...subs.map(x => x[0])]);
  assert.equal(new Set(slugs).size, slugs.length, 'category slugs are unique in the seed');
  const svcSlugs = CATALOG.flatMap(m => m[5].flatMap(s => s[5].map(v => v[0])));
  assert.equal(new Set(svcSlugs).size, svcSlugs.length, 'service slugs are unique in the seed');
  assert.equal(count(db, 'catalog_services'), svcSlugs.length);
  for (const code of CATEGORIES) {
    const c = db.prepare('SELECT parent_id, active FROM categories WHERE legacy_code=?').get(code);
    assert.ok(c && c.parent_id && c.active, `legacy code ${code} maps to an active subcategory`);
  }
  // Regulated: medical/dental by main category; psychology overrides wellness; pet grooming overrides veterinary.
  const reg = s => db.prepare('SELECT regulated FROM categories WHERE slug=?').get(s).regulated;
  assert.deepEqual([reg('implants'), reg('hair-salon'), reg('psychology'), reg('pet-grooming')], [1, 0, 1, 0]);
  const implant = db.prepare(`SELECT s.name_fa, s.synonyms_fa, c.slug sub, p.slug main FROM catalog_services s JOIN categories c ON c.id=s.category_id
    JOIN categories p ON p.id=c.parent_id WHERE s.slug='dental-implant'`).get();
  assert.deepEqual({ ...implant }, { name_fa: 'ایمپلنت دندان', synonyms_fa: 'ایمپلنت|کاشت دندان', sub: 'implants', main: 'dental' });
});

test('catalog: seeding is idempotent and never overwrites edits made later', () => {
  const db = openDb();
  const n = [count(db, 'categories'), count(db, 'catalog_services')];
  db.prepare("UPDATE categories SET name_fa='زیبایی', active=0 WHERE slug='beauty'").run();
  seedCatalog(db); seedCatalog(db);
  assert.deepEqual([count(db, 'categories'), count(db, 'catalog_services')], n);
  assert.deepEqual({ ...db.prepare("SELECT name_fa, active FROM categories WHERE slug='beauty'").get() }, { name_fa: 'زیبایی', active: 0 });
});

test('migration: an existing database gains the taxonomy, keeps its rows, links old codes once, and re-opens', () => {
  const file = join(tmpdir(), `nobatyar-cat-${process.pid}-${Date.now()}.db`);
  try {
    const raw = new DatabaseSync(file);
    raw.exec(SCHEMA.split('-- Marketplace taxonomy')[0]); // everything before this phase
    raw.exec("ALTER TABLE businesses ADD COLUMN category TEXT");
    raw.exec("INSERT INTO businesses(slug,name,category) VALUES('a','الف','hair'),('b','ب','dental'),('c','ج',NULL),('d','د','')");
    raw.exec("INSERT INTO services(business_id,name,duration_min,price) VALUES(1,'کوتاهی مو',45,650000)");
    raw.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(file);
      assert.equal(count(db, 'businesses'), 4);
      assert.deepEqual({ ...db.prepare('SELECT name, price, catalog_service_id FROM services').get() }, { name: 'کوتاهی مو', price: 650000, catalog_service_id: null });
      assert.deepEqual(primaryOf(db, 1), ['hair-salon']);
      assert.deepEqual(primaryOf(db, 2), ['general-dentistry']);
      assert.deepEqual([primaryOf(db, 3), primaryOf(db, 4)], [[], []], 'no code, no category');
      assert.equal(count(db, 'business_categories'), 2, 'second open adds nothing');
      db.close();
    }
  } finally { rmSync(file, { force: true }); }
});

test('catalog: saving the old category in the panel keeps the primary category in step (that business only)', () => {
  const db = openDb();
  const a = seedSalon(db), b = Number(db.prepare("INSERT INTO businesses(slug,name,category) VALUES('other','دیگری','spa')").run().lastInsertRowid);
  backfillBusinessCategories(db);
  const owner = { id: 1, businessId: a, role: 'owner' };
  adminSaveSettings(db, owner, { category: 'nails' });
  assert.deepEqual(primaryOf(db, a), ['nails']);
  adminSaveSettings(db, owner, { category: 'dental' });
  assert.deepEqual(primaryOf(db, a), ['general-dentistry'], 'old primary replaced, not added');
  adminSaveSettings(db, owner, { category: '' });
  assert.deepEqual(primaryOf(db, a), []);
  assert.deepEqual(primaryOf(db, b), ['spa-massage'], 'other business untouched');
  adminSaveSettings(db, owner, { city: 'تهران' });
  assert.deepEqual(primaryOf(db, b), ['spa-massage']);
});

test('catalog tree: active only, display order, Persian or English, inactive main hides its children', () => {
  const db = openDb();
  const fa = categoryTree(db, 'fa');
  assert.equal(fa.lang, 'fa');
  assert.equal(fa.categories.length, 9);
  const dental = fa.categories.find(c => c.slug === 'dental');
  assert.deepEqual({ name: dental.name, icon: dental.icon, regulated: dental.regulated, image: dental.image }, { name: 'دندان‌پزشکی', icon: 'tooth', regulated: true, image: null });
  assert.equal(dental.children[0].slug, 'general-dentistry');
  assert.equal(dental.children.find(c => c.slug === 'implants').serviceCount, 1);
  assert.equal(categoryTree(db, 'en').categories[2].name, 'Dental Care');
  assert.equal(categoryTree(db, 'xx').lang, 'fa', 'unknown language falls back to Persian');
  db.prepare("UPDATE categories SET active=0 WHERE slug IN ('veterinary','implants')").run();
  const t = categoryTree(db);
  assert.ok(!t.categories.some(c => c.slug === 'veterinary'));
  assert.ok(!t.categories.find(c => c.slug === 'dental').children.some(c => c.slug === 'implants'));
});

// Phase 2: discovery filters by the taxonomy; the homepage cards come from the tree.
function market() {
  const db = openDb();
  const add = (slug, category, { listed = 1, lat = 35.7 } = {}) => {
    const id = Number(db.prepare('INSERT INTO businesses(slug,name,lat,lng,category,listed) VALUES(?,?,?,?,?,?)').run(slug, 'مجموعه ' + slug, lat, 51.4, category, listed).lastInsertRowid);
    db.prepare("INSERT INTO services(business_id,name,duration_min,price) VALUES(?,'خدمت',30,100000)").run(id);
    return id;
  };
  const ids = { hair: add('hair1', 'hair'), nails: add('nails1', 'nails'), dent: add('dent1', 'dental'), hidden: add('hidden1', 'hair', { listed: 0 }), nomap: add('nomap1', 'nails', { lat: null }) };
  backfillBusinessCategories(db);
  ids.late = add('late1', 'barber');                                                     // inserted after the backfill: no category rows
  const both = add('both1', 'hair'); backfillBusinessCategories(db);                     // then given a second category
  db.prepare("INSERT INTO business_categories(business_id, category_id) SELECT ?, id FROM categories WHERE slug='nails'").run(both);
  const moved = add('moved1', 'hair'); backfillBusinessCategories(db);                   // old code says hair, rows say implants
  db.prepare("UPDATE business_categories SET category_id=(SELECT id FROM categories WHERE slug='implants') WHERE business_id=?").run(moved);
  return { db, ids };
}
const found = (db, category) => discover(db, new URLSearchParams(category ? { category } : {})).results.map(r => r.slug).sort();

test('discover: filter by main category, subcategory or old code; a main category covers its subcategories', () => {
  const { db } = market();
  assert.deepEqual(found(db, 'beauty'), ['both1', 'hair1', 'late1', 'nails1']);
  assert.deepEqual(found(db, 'nails'), ['both1', 'nails1'], 'a second (non-primary) category counts too');
  assert.deepEqual(found(db, 'hair-salon'), ['both1', 'hair1']);
  assert.deepEqual(found(db, 'hair'), ['both1', 'hair1'], 'old code = its subcategory (old links keep working)');
  assert.deepEqual(found(db, 'barber'), ['late1'], 'no category rows yet: the old code still finds it');
  assert.deepEqual(found(db, 'dental'), ['dent1', 'moved1'], "'dental' is the main category (slug wins over the old code)");
  assert.deepEqual(found(db, 'implants'), ['moved1']);
  assert.ok(!found(db, 'hair-salon').includes('moved1'), 'category rows win over a stale old code');
  assert.deepEqual(found(db, 'veterinary'), []);
  const r = discover(db, new URLSearchParams({ category: 'hair' }));
  assert.deepEqual(r.filter.category, { slug: 'hair-salon', name: 'آرایشگاه زنانه', main: 'beauty' });
  assert.deepEqual(r.results.find(x => x.slug === 'hair1').primaryCategory, { slug: 'hair-salon', name: 'آرایشگاه زنانه', main: 'beauty' });
  assert.equal(discover(db, new URLSearchParams()).filter.category, null);
  const all = discover(db, new URLSearchParams()).results;
  assert.deepEqual(all.find(x => x.slug === 'late1').primaryCategory, { slug: 'barbershop', name: 'آرایشگاه مردانه', main: 'beauty' }, 'shown from the old code');
  assert.equal(all.find(x => x.slug === 'moved1').primaryCategory.slug, 'implants');
  db.prepare("UPDATE categories SET active=0 WHERE slug IN ('nails','wellness')").run();
  assert.deepEqual(found(db, 'beauty'), ['both1', 'hair1', 'late1'], 'an inactive subcategory drops out of its main category');
  for (const bad of ['nails', 'spa-massage', 'casino', "x' OR 1=1--"])
    assert.throws(() => discover(db, new URLSearchParams({ category: bad })), e => e.code === 'bad_query', bad);
});

test('catalog tree: businessCount = discoverable businesses, each counted once per main category', () => {
  const { db } = market();
  const t = categoryTree(db), main = s => t.categories.find(c => c.slug === s), sub = (m, s) => main(m).children.find(c => c.slug === s);
  assert.equal(main('beauty').businessCount, 4, 'hidden, no-map and implant-moved businesses are not counted; both1 once');
  assert.deepEqual([sub('beauty', 'hair-salon').businessCount, sub('beauty', 'nails').businessCount, sub('beauty', 'barbershop').businessCount], [2, 2, 1]);
  assert.deepEqual([main('dental').businessCount, sub('dental', 'implants').businessCount, main('veterinary').businessCount], [2, 1, 0]);
});

test('HTTP: GET /api/catalog/categories (public, rate-limited per IP)', async () => {
  const db = openDb(); seedOwner(db, seedSalon(db), '09121234567', 'pass-12345');
  const app = createApp({ db, limits: { discover: 2 } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const r = await fetch(base + '/api/catalog/categories?lang=en');
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.lang, 'en');
    assert.equal(body.categories[0].name, 'Beauty & Personal Care');
    assert.equal((await fetch(base + '/api/catalog/categories')).status, 200);
    assert.equal((await fetch(base + '/api/catalog/categories')).status, 429);
    assert.equal((await fetch(base + '/api/catalog/categories/x/y')).status, 404);
  } finally { app.server.close(); }
});
