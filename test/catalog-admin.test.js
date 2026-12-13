// Phase 3 of the taxonomy: owners choose their categories and link services to catalog services; moderators manage the taxonomy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createPlatformAdmin } from '../src/platform.js';
import { adminCategories, adminSaveCategories, adminSaveService, adminServices, adminSaveSettings } from '../src/admin.js';
import { catalogAdminTree, saveCategory, saveCatalogService } from '../src/catalog-admin.js';
import { categoryTree } from '../src/catalog.js';
import { discover } from '../src/discover.js';

const cats = (db, bid) => db.prepare(`SELECT c.slug, bc.is_primary p FROM business_categories bc JOIN categories c ON c.id=bc.category_id
  WHERE bc.business_id=? ORDER BY bc.is_primary DESC, c.slug`).all(bid).map(r => (r.p ? '*' : '') + r.slug);
const legacy = (db, bid) => db.prepare('SELECT category FROM businesses WHERE id=?').get(bid).category;
const catalogId = (db, slug) => db.prepare('SELECT id FROM catalog_services WHERE slug=?').get(slug).id;
const rejects = (fn, code) => assert.throws(fn, e => e.code === code, code);

function twoShops() {
  const db = openDb();
  const a = seedSalon(db);
  const b = Number(db.prepare("INSERT INTO businesses(slug,name,category) VALUES('b','دیگری','spa')").run().lastInsertRowid);
  adminSaveSettings(db, { id: 9, businessId: b, role: 'owner' }, { category: 'spa' });
  return { db, a, b, owner: { id: 1, businessId: a, role: 'owner' } };
}

test('owner categories: primary + extras replace the old set, old code follows the primary, other business untouched', () => {
  const { db, a, b, owner } = twoShops();
  db.prepare("UPDATE businesses SET category='hair' WHERE id=?").run(a); // no category rows yet: the old code is shown as primary
  assert.equal(adminCategories(db, owner).primary, 'hair-salon');
  assert.deepEqual(adminSaveCategories(db, owner, { primary: 'nails', extra: ['brows-lashes', 'makeup', 'nails', 'brows-lashes'] }),
    { primary: 'nails', extra: ['brows-lashes', 'makeup'], category: 'nails' });
  assert.deepEqual(cats(db, a), ['*nails', 'brows-lashes', 'makeup']);
  const view = adminCategories(db, owner);
  assert.deepEqual([view.primary, view.extra, view.maxExtra], ['nails', ['brows-lashes', 'makeup'], 4]);
  assert.equal(view.tree.length, 9);
  assert.ok(view.services.some(s => s.name === 'ایمپلنت دندان' && s.category === 'implants'));
  adminSaveCategories(db, owner, { primary: 'makeup', extra: [] });                 // a subcategory without an old code
  assert.deepEqual([cats(db, a), legacy(db, a)], [['*makeup'], null]);
  adminSaveCategories(db, owner, { primary: '' });
  assert.deepEqual([cats(db, a), legacy(db, a)], [[], null]);
  assert.deepEqual([cats(db, b), legacy(db, b)], [['*spa-massage'], 'spa'], 'other business untouched');
  for (const bad of [{ primary: 'beauty' }, { primary: 'nope' }, { primary: '', extra: ['nails'] }, { primary: 'nails', extra: 'makeup' },
    { primary: 'nails', extra: ['makeup', 'waxing', 'brows-lashes', 'skin-care', 'hair-salon'] }])
    rejects(() => adminSaveCategories(db, owner, bad), 'bad_categories');
  db.prepare("UPDATE categories SET active=0 WHERE slug='waxing'").run();
  rejects(() => adminSaveCategories(db, owner, { primary: 'nails', extra: ['waxing'] }), 'bad_categories');
  assert.deepEqual(cats(db, a), [], 'a rejected save changes nothing');
});

test('owner categories: discovery finds the business in every chosen category', () => {
  const { db, a, owner } = twoShops();
  db.prepare("UPDATE businesses SET listed=1, lat=35.7, lng=51.4 WHERE id=?").run(a);
  adminSaveCategories(db, owner, { primary: 'hair-salon', extra: ['implants'] });
  const found = c => discover(db, new URLSearchParams({ category: c })).results.map(r => r.slug);
  assert.deepEqual([found('hair-salon'), found('implants'), found('dental'), found('nails')], [['leila'], ['leila'], ['leila'], []]);
  assert.equal(categoryTree(db).categories.find(c => c.slug === 'dental').businessCount, 1);
});

test('services: link to a catalog service, keep it when not sent, clear it, reject unknown or switched-off ones', () => {
  const { db, b, owner } = twoShops();
  const sid = adminServices(db, owner)[0].id, implant = catalogId(db, 'dental-implant'), cut = catalogId(db, 'haircut');
  const base = { name: 'کوتاهی مو', duration_min: 45, price: 650000 };
  const linkOf = () => adminServices(db, owner).find(s => s.id === sid).catalogServiceId;
  assert.equal(linkOf(), null);
  adminSaveService(db, owner, sid, { ...base, catalogServiceId: cut });
  assert.equal(linkOf(), cut);
  adminSaveService(db, owner, sid, { ...base, price: 700000 });
  assert.equal(linkOf(), cut, 'not sent = unchanged');
  adminSaveService(db, owner, sid, { ...base, catalogServiceId: null });
  assert.equal(linkOf(), null);
  const { id } = adminSaveService(db, owner, 0, { name: 'ایمپلنت', duration_min: 60, price: 1, catalogServiceId: implant });
  assert.equal(adminServices(db, owner).find(s => s.id === id).catalogServiceId, implant);
  for (const v of [999999, 'x', -1]) rejects(() => adminSaveService(db, owner, sid, { ...base, catalogServiceId: v }), 'bad_service');
  db.prepare("UPDATE catalog_services SET active=0 WHERE slug='haircut'").run();
  rejects(() => adminSaveService(db, owner, sid, { ...base, catalogServiceId: cut }), 'bad_service');
  db.prepare("UPDATE categories SET active=0 WHERE slug='dental'").run(); // switched-off main category
  rejects(() => adminSaveService(db, owner, sid, { ...base, catalogServiceId: implant }), 'bad_service');
  const other = Number(db.prepare("INSERT INTO services(business_id,name,duration_min,price) VALUES(?,'اسپا',60,1)").run(b).lastInsertRowid);
  rejects(() => adminSaveService(db, owner, other, { ...base, catalogServiceId: null }), 'service_not_found');
  assert.equal(db.prepare('SELECT catalog_service_id c FROM services WHERE id=?').get(other).c, null);
});

test('moderator taxonomy: create, edit, switch off, move; validation and fixed slugs', () => {
  const db = openDb();
  assert.deepEqual(saveCategory(db, '', { slug: 'kids', nameFa: 'کودکان', nameEn: 'Kids', icon: 'dots' }),
    { slug: 'kids', nameFa: 'کودکان', nameEn: 'Kids', icon: 'dots', regulated: false, active: true, sortOrder: 100, legacyCode: null });
  const sub = saveCategory(db, '', { slug: 'kids-haircut', nameFa: 'کوتاهی کودک', nameEn: 'Kids Haircut', parent: 'kids' });
  assert.deepEqual([sub.icon, sub.sortOrder], [null, 10]);
  assert.equal(saveCategory(db, '', { slug: 'dental-kids', nameFa: 'دندان کودک', nameEn: 'Kids Dental', parent: 'dental' }).regulated, true, 'inherits regulated');
  const svc = saveCatalogService(db, '', { slug: 'kids-cut', category: 'kids-haircut', nameFa: 'کوتاهی موی کودک', nameEn: 'Kids cut', synonymsFa: ' اصلاح  بچه |اصلاح بچه|کوتاهی بچه' });
  assert.deepEqual([svc.synonymsFa, svc.synonymsEn, svc.active], [['اصلاح بچه', 'کوتاهی بچه'], [], true]);
  for (const [fn, input, code] of [
    [saveCategory, { slug: 'Bad Slug', nameFa: 'ای', nameEn: 'xx' }, 'bad_catalog'],
    [saveCategory, { slug: 'beauty', nameFa: 'زیبایی', nameEn: 'Beauty' }, 'slug_taken'],
    [saveCategory, { slug: 'deep', nameFa: 'عمیق', nameEn: 'Deep', parent: 'kids-haircut' }, 'bad_catalog'],   // only two levels
    [saveCategory, { slug: 'sub-icon', nameFa: 'آیکون', nameEn: 'Icon', parent: 'kids', icon: 'paw' }, 'bad_catalog'],
    [saveCategory, { slug: 'bad-icon', nameFa: 'آیکون', nameEn: 'Icon', icon: '<svg>' }, 'bad_catalog'],
    [saveCategory, { slug: 'x', nameFa: 'ا', nameEn: 'X' }, 'bad_catalog'],
    [saveCatalogService, { slug: 'on-main', category: 'kids', nameFa: 'روی اصلی', nameEn: 'On main' }, 'bad_catalog'],
    [saveCatalogService, { slug: 'kids-cut', category: 'kids-haircut', nameFa: 'تکراری', nameEn: 'Dup' }, 'slug_taken'],
    [saveCatalogService, { slug: 'many', category: 'kids-haircut', nameFa: 'زیاد', nameEn: 'Many', synonymsFa: Array.from({ length: 31 }, (_, i) => 'م' + i) }, 'bad_catalog'],
  ]) rejects(() => fn(db, '', input), code);
  const ed = saveCategory(db, 'beauty', { nameFa: 'زیبایی', icon: 'lotus', sortOrder: 5 });
  assert.deepEqual([ed.nameFa, ed.nameEn, ed.icon, ed.sortOrder, ed.slug], ['زیبایی', 'Beauty & Personal Care', 'lotus', 5, 'beauty']);
  rejects(() => saveCategory(db, 'hair-salon', { icon: 'paw' }), 'bad_catalog');
  rejects(() => saveCategory(db, 'beauty', { slug: 'new-slug' }), 'bad_catalog'); // nothing allowed to save
  rejects(() => saveCategory(db, 'nope', { nameFa: 'هیچ' }), 'category_not_found');
  rejects(() => saveCategory(db, 'beauty', { active: 'no' }), 'bad_catalog');
  saveCategory(db, 'kids', { active: false });
  assert.ok(!categoryTree(db).categories.some(c => c.slug === 'kids'), 'switched off = hidden from the public tree');
  assert.equal(catalogAdminTree(db).categories.find(c => c.slug === 'kids').active, false, 'still listed for moderators');
  const moved = saveCatalogService(db, 'kids-cut', { category: 'hair-salon', synonymsEn: ['kids haircut'], active: false });
  assert.deepEqual([moved.category, moved.synonymsEn, moved.active, moved.nameFa], ['hair-salon', ['kids haircut'], false, 'کوتاهی موی کودک']);
  rejects(() => saveCatalogService(db, 'kids-cut', { category: 'beauty' }), 'bad_catalog');
  rejects(() => saveCatalogService(db, 'nope', { nameFa: 'هیچ' }), 'catalog_service_not_found');
});

test('moderator tree: switched-off rows included, with business and service usage counts', () => {
  const { db, owner } = twoShops();
  adminSaveCategories(db, owner, { primary: 'hair-salon', extra: ['nails'] });
  const sid = adminServices(db, owner)[0].id;
  adminSaveService(db, owner, sid, { name: 'کوتاهی مو', duration_min: 45, price: 650000, catalogServiceId: catalogId(db, 'haircut') });
  db.prepare("UPDATE categories SET active=0 WHERE slug='makeup'").run();
  const t = catalogAdminTree(db), beauty = t.categories.find(c => c.slug === 'beauty');
  const hair = beauty.children.find(c => c.slug === 'hair-salon');
  assert.deepEqual([t.categories.length, t.icons.length], [9, 9]);
  assert.deepEqual([hair.businesses, hair.legacyCode], [1, 'hair']);
  assert.equal(hair.services.find(s => s.slug === 'haircut').linkedServices, 1);
  assert.equal(beauty.children.find(c => c.slug === 'makeup').active, false);
});

test('HTTP: owner category endpoints; taxonomy endpoints only for platform admins', async () => {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  createPlatformAdmin(db, { phone: '09350000000', name: 'ناظر', password: 'admin-pass-2026' });
  const app = createApp({ db });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (path, { token, body } = {}) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  try {
    const [, { token }] = await j('/api/auth/login', { body: { phone: '09121234567', password: 'pass-12345' } });
    const [, { token: pa }] = await j('/api/platform/login', { body: { phone: '09350000000', password: 'admin-pass-2026' } });
    assert.equal((await j('/api/admin/categories'))[0], 401);
    const [s1, saved] = await j('/api/admin/categories', { token, body: { primary: 'hair-salon', extra: ['nails'] } });
    assert.deepEqual([s1, saved.primary, saved.category], [200, 'hair-salon', 'hair']);
    const [s2, view] = await j('/api/admin/categories', { token });
    assert.deepEqual([s2, view.extra], [200, ['nails']]);
    const [s3, err] = await j('/api/admin/categories', { token, body: { primary: 'beauty' } });
    assert.deepEqual([s3, err.error, err.category], [400, 'bad_categories', 'beauty']);
    assert.equal((await j('/api/platform/catalog', { token }))[0], 401, 'an owner token is not a moderator token');
    assert.equal((await j('/api/platform/catalog'))[0], 401);
    const [s4, tree] = await j('/api/platform/catalog', { token: pa });
    assert.deepEqual([s4, tree.categories.length], [200, 9]);
    const [s5, created] = await j('/api/platform/catalog/services', { token: pa, body: { slug: 'bang-cut', category: 'hair-salon', nameFa: 'کوتاهی چتری', nameEn: 'Bang cut' } });
    assert.deepEqual([s5, created.category], [201, 'hair-salon']);
    const [s6, upd] = await j('/api/platform/catalog/categories/nails', { token: pa, body: { nameFa: 'ناخن و مانیکور' } });
    assert.deepEqual([s6, upd.nameFa], [200, 'ناخن و مانیکور']);
    assert.equal((await j('/api/platform/catalog/categories', { token: pa, body: { slug: 'nails', nameFa: 'ناخن', nameEn: 'Nails' } }))[0], 409);
    assert.equal((await j('/api/platform/catalog/categories/nails/x', { token: pa, body: {} }))[0], 404);
    const [, pub] = await j('/api/catalog/categories');
    assert.equal(pub.categories[0].children.find(c => c.slug === 'nails').name, 'ناخن و مانیکور', 'edits show up publicly');
  } finally { app.server.close(); }
});
