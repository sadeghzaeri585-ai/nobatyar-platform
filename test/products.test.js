import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, SCHEMA } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { saveProduct, adjustStock, listProducts, getProduct, stockHistory, num } from '../src/products.js';

const NOW = Date.parse('2026-12-21T06:00:00Z');
const ctx = (businessId, now = NOW) => ({ businessId, actor: 'owner:1', now });
const belt = (extra = {}) => ({ title: 'کمربند چرم', description: 'چرم طبیعی', status: 'active', variants: [{ label: 'مشکی', price: '۴۵۰٬۰۰۰', initialStock: '۵' }, { label: 'قهوه‌ای', price: 450000, initialStock: 2 }], ...extra });
const biz2 = (db, slug) => Number(db.prepare('INSERT INTO businesses(slug,name) VALUES(?,?)').run(slug, slug).lastInsertRowid);
const err = (fn, code) => assert.throws(fn, e => e.code === code);

test('products: create with variants; Persian digits and separators; starting stock goes to the ledger', () => {
  const db = openDb(); const bid = seedSalon(db);
  const p = saveProduct(db, ctx(bid), 0, belt());
  assert.equal(p.status, 'active'); assert.equal(p.variants.length, 2);
  assert.deepEqual(p.variants.map(v => [v.label, v.price, v.onHand, v.available]), [['مشکی', 450000, 5, 5], ['قهوه‌ای', 450000, 2, 2]]);
  const h = stockHistory(db, bid, p.variants[0].id);
  assert.equal(h.length, 1); assert.equal(h[0].reason, 'initial'); assert.equal(h[0].delta, 5); assert.equal(h[0].onHandAfter, 5);
  assert.equal(num('۱۲٬۰۰۰'), 12000); assert.equal(num('12,000'), 12000); assert.ok(Number.isNaN(num('12a')));
});

test('products: validation — title, labels, duplicate labels/SKUs, price rules, variant count, status', () => {
  const db = openDb(); const bid = seedSalon(db);
  err(() => saveProduct(db, ctx(bid), 0, belt({ title: 'ک' })), 'bad_product');
  err(() => saveProduct(db, ctx(bid), 0, belt({ status: 'sold' })), 'bad_status');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [] })), 'bad_variant');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ price: 1000 }, { price: 1000 }] })), 'bad_variant'); // two variants need labels
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ label: 'a', price: 1000 }, { label: 'a', price: 1000 }] })), 'bad_variant');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ label: 'a', sku: 'X', price: 1000 }, { label: 'b', sku: 'X', price: 1000 }] })), 'duplicate_sku');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ price: 12.5 }] })), 'bad_price');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ price: 500 }] })), 'price_too_low'); // active needs >= 1000 toman (gateway minimum)
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ price: 5000, active: false }] })), 'nothing_to_sell');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ price: 5000, initialStock: -1 }] })), 'bad_quantity');
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: Array.from({ length: 31 }, (_, i) => ({ label: 'v' + i, price: 5000 })) })), 'bad_variant');
  // A draft may still be priced at 0 while the owner fills it in.
  assert.equal(saveProduct(db, ctx(bid), 0, { title: 'پیش‌نویس', variants: [{ price: 0 }] }).status, 'draft');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM products').get().n, 1); // nothing half-written by the failed attempts
});

test('products: update keeps stock, switches off dropped variants, adds new ones; SKU unique per business', () => {
  const db = openDb(); const bid = seedSalon(db), other = biz2(db, 'other');
  const p = saveProduct(db, ctx(bid), 0, belt({ variants: [{ label: 'مشکی', sku: 'BLT-1', price: 450000, initialStock: 5 }, { label: 'قهوه‌ای', price: 450000, initialStock: 2 }] }));
  const [black, brown] = p.variants;
  const u = saveProduct(db, ctx(bid, NOW + 1000), p.id, { title: 'کمربند چرم مردانه', status: 'active', variants: [{ id: black.id, label: 'مشکی', sku: 'BLT-1', price: 480000, initialStock: 99 }, { label: 'سرمه‌ای', price: 480000, initialStock: 3 }] });
  const byLabel = Object.fromEntries(u.variants.map(v => [v.label, v]));
  assert.equal(byLabel['مشکی'].price, 480000); assert.equal(byLabel['مشکی'].onHand, 5); // initialStock ignored on an existing variant
  assert.equal(byLabel['قهوه‌ای'].active, false); assert.equal(byLabel['قهوه‌ای'].onHand, 2); // kept, switched off
  assert.equal(byLabel['سرمه‌ای'].onHand, 3);
  err(() => saveProduct(db, ctx(bid), 0, belt({ variants: [{ sku: 'BLT-1', price: 5000 }] })), 'duplicate_sku');
  assert.equal(saveProduct(db, ctx(other), 0, belt({ variants: [{ sku: 'BLT-1', price: 5000 }] })).variants[0].sku, 'BLT-1'); // another business may reuse it
  err(() => saveProduct(db, ctx(bid), p.id, { title: 'x x', variants: [{ id: brown.id + 1000, price: 1 }] }), 'variant_not_found');
});

test('stock: delta or counted number, never below zero or below reserved; one ledger row per change', () => {
  const db = openDb(); const bid = seedSalon(db);
  const v = saveProduct(db, ctx(bid), 0, belt()).variants[0];
  assert.equal(adjustStock(db, ctx(bid), v.id, { delta: '+۳', reason: 'returned' }).onHand, 8);
  assert.equal(adjustStock(db, ctx(bid), v.id, { count: 6, reason: 'correction', note: 'شمارش انبار' }).onHand, 6);
  assert.equal(adjustStock(db, ctx(bid), v.id, { count: 6 }).changed, false); // same number: no ledger row
  err(() => adjustStock(db, ctx(bid), v.id, { delta: -7 }), 'below_reserved'); // 6 - 7 < 0
  err(() => adjustStock(db, ctx(bid), v.id, { delta: 0 }), 'bad_quantity');
  err(() => adjustStock(db, ctx(bid), v.id, { delta: 2, reason: 'sell' }), 'bad_reason'); // order reasons are for the order engine only
  db.prepare('UPDATE product_variants SET reserved=4 WHERE id=?').run(v.id); // as an unpaid order would (C1b)
  err(() => adjustStock(db, ctx(bid), v.id, { count: 3 }), 'below_reserved');
  assert.equal(adjustStock(db, ctx(bid), v.id, { delta: -2, reason: 'damaged' }).available, 0);
  assert.throws(() => db.prepare('UPDATE product_variants SET on_hand=1 WHERE id=?').run(v.id), /CHECK/); // the table refuses reserved > on_hand too
  const h = stockHistory(db, bid, v.id);
  assert.deepEqual(h.map(r => [r.reason, r.delta, r.onHandAfter]), [['damaged', -2, 4], ['correction', -2, 6], ['returned', 3, 8], ['initial', 5, 5]]);
  assert.equal(h.find(r => r.reason === 'correction').note, 'شمارش انبار');
  const untracked = saveProduct(db, ctx(bid), 0, { title: 'کارت هدیه', status: 'active', variants: [{ price: 100000, trackStock: false }] }).variants[0];
  assert.equal(untracked.available, null);
  err(() => adjustStock(db, ctx(bid), untracked.id, { delta: 1 }), 'stock_not_tracked');
});

test('products: listing filters by status; another business never sees or changes them', () => {
  const db = openDb(); const a = seedSalon(db), b = biz2(db, 'b2');
  const p = saveProduct(db, ctx(a), 0, belt());
  saveProduct(db, ctx(a), 0, { title: 'پیش‌نویس', variants: [{ price: 0 }] });
  assert.equal(listProducts(db, a).length, 2); assert.equal(listProducts(db, a, { status: 'active' }).length, 1);
  err(() => listProducts(db, a, { status: 'x' }), 'bad_status');
  assert.equal(listProducts(db, b).length, 0);
  err(() => getProduct(db, b, p.id), 'product_not_found');
  err(() => saveProduct(db, ctx(b), p.id, belt()), 'product_not_found');
  err(() => adjustStock(db, ctx(b), p.variants[0].id, { delta: 1 }), 'variant_not_found');
  err(() => stockHistory(db, b, p.variants[0].id), 'variant_not_found');
  assert.equal(getProduct(db, a, p.id).variants[0].onHand, 5);
});

test('HTTP: owner manages products and stock; staff can only read; login required', async () => {
  const db = openDb(); const bid = seedSalon(db);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  createUser(db, { businessId: bid, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  const app = createApp({ db, now: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
  try {
    const owner = await login('09121234567'), staff = await login('09127654321');
    assert.equal((await j('/api/admin/products'))[0], 401);
    const [s1, p] = await j('/api/admin/products', { method: 'POST', token: owner, body: belt() });
    assert.equal(s1, 201); assert.equal(p.createdBy.startsWith('owner:'), true);
    const [s2, e2] = await j('/api/admin/products', { method: 'POST', token: owner, body: belt({ variants: [{ price: 10 }] }) });
    assert.equal(s2, 400); assert.equal(e2.error, 'price_too_low');
    const [s3, upd] = await j(`/api/admin/products/${p.id}`, { method: 'POST', token: owner, body: { ...belt(), status: 'archived', variants: p.variants.map(v => ({ id: v.id, label: v.label, price: v.price })) } });
    assert.equal(s3, 200); assert.equal(upd.status, 'archived');
    const vid = p.variants[0].id;
    const [s4, st] = await j(`/api/admin/variants/${vid}/stock`, { method: 'POST', token: owner, body: { delta: -1, reason: 'damaged' } });
    assert.equal(s4, 200); assert.equal(st.onHand, 4);
    const [s5, hist] = await j(`/api/admin/variants/${vid}/stock`, { token: owner });
    assert.equal(s5, 200); assert.equal(hist[0].reason, 'damaged');
    // staff: read yes, change no
    const [s6, list] = await j('/api/admin/products', { token: staff });
    assert.equal(s6, 200); assert.equal(list.length, 1);
    assert.equal((await j(`/api/admin/products/${p.id}`, { token: staff }))[0], 200);
    for (const [path, body] of [['/api/admin/products', belt()], [`/api/admin/products/${p.id}`, belt()], [`/api/admin/variants/${vid}/stock`, { delta: 1 }]]) {
      const [s, e] = await j(path, { method: 'POST', token: staff, body });
      assert.equal(s, 403, path); assert.equal(e.error, 'owner_only');
    }
    assert.equal((await j(`/api/admin/variants/${vid}/stock`, { token: staff }))[0], 403);
    assert.equal((await j('/api/admin/products/99999', { token: owner }))[0], 404);
  } finally { app.server.close(); }
});

test('migration: a database from before C1a opens, gains the product tables and keeps its data', () => {
  const path = join(tmpdir(), `ny-c1a-${process.pid}-${Date.now()}.db`);
  const old = new DatabaseSync(path);
  // The schema as it was before C1a: everything up to (not including) the products block.
  old.exec(SCHEMA.slice(0, SCHEMA.indexOf('-- Products (C1a)')));
  old.exec("INSERT INTO businesses(id,slug,name,timezone) VALUES(7,'old','قدیمی','Asia/Tehran')");
  old.close();
  const db = openDb(path);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  for (const t of ['products', 'product_variants', 'stock_movements']) assert.ok(tables.includes(t), t);
  assert.equal(db.prepare('SELECT name FROM businesses WHERE id=7').get().name, 'قدیمی');
  assert.equal(saveProduct(db, ctx(7), 0, belt()).variants.length, 2);
  db.close();
  const again = openDb(path); assert.equal(listProducts(again, 7).length, 1); again.close();
});
