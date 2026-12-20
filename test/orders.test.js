import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { apply } from '../src/builder/ops.js';
import { publish } from '../src/storefront.js';
import { getBusiness } from '../src/availability.js';
import { placeOrder, setOrderStatus, expireOrders, customerOrder, customerCancel, listOrders, PENDING_TTL_MS } from '../src/orders.js';

const NOW = Date.parse('2026-12-21T06:00:00Z');
const err = (fn, code) => assert.throws(fn, e => e.code === code, code);
let phoneN = 0;
/** A published shop with two tracked products and one untracked gift card. */
function shop(db, slug = 'shop', extra = []) {
  const id = Number(db.prepare("INSERT INTO businesses(slug,name,timezone,status) VALUES(?,?,'Asia/Tehran','draft')").run(slug, 'فروشگاه ' + slug).lastInsertRowid);
  const uid = createUser(db, { businessId: id, phone: `0912${String(++phoneN).padStart(7, '0')}`, name: 'مالک', password: 'pass-12345', role: 'owner' });
  const user = { businessId: id, id: uid, role: 'owner' };
  apply(db, user, [{ op: 'set_model', model: 'retail' }, { op: 'upsert_product', title: 'شامپو', variants: [{ price: 380000, stock: 5 }] },
    { op: 'upsert_product', title: 'کرم', variants: [{ price: 150000, stock: 1 }] }, { op: 'set_shop', delivery: true, deliveryFee: 50000 }, ...extra], NOW);
  publish(db, id, NOW);
  const v = t => db.prepare('SELECT v.* FROM product_variants v JOIN products p ON p.id=v.product_id WHERE p.title=? AND v.business_id=?').get(t, id);
  return { id, user, biz: getBusiness(db, slug), v };
}
const buyer = { name: 'مریم', phone: '۰۹۱۲۱۱۱۲۲۳۳' };

test('order: prices and totals come from the database; stock is held; same product lines are merged', () => {
  const db = openDb(); const s = shop(db);
  const sh = s.v('شامپو');
  const { order, token } = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: '۲', price: 1 }, { variantId: sh.id, qty: 1 }], delivery: 'delivery', address: { city: 'تهران', line: 'خیابان ولیعصر، پلاک ۱۲', postal: '۱۲۳۴۵۶۷۸۹۰' } }, NOW);
  assert.equal(order.status, 'pending'); assert.equal(order.items.length, 1); assert.equal(order.items[0].qty, 3);
  assert.equal(order.subtotal, 1140000); assert.equal(order.deliveryFee, 50000); assert.equal(order.total, 1190000);
  assert.equal(order.phone, '+989121112233'); assert.equal(order.address.postal, '1234567890');
  assert.match(token, /^[a-f0-9]{36}$/);
  const after = s.v('شامپو'); assert.equal(after.on_hand, 5); assert.equal(after.reserved, 3);
  assert.equal(db.prepare("SELECT reason, reserved_delta FROM stock_movements WHERE order_id=?").get(order.id).reserved_delta, 3);
  assert.equal(db.prepare('SELECT token_hash FROM orders WHERE id=?').get(order.id).token_hash.length, 64); // only the hash is stored
});

test('order: validation — empty cart, quantities, address for delivery, pickup-only shops, products not on sale', () => {
  const db = openDb(); const s = shop(db);
  const sh = s.v('شامپو');
  err(() => placeOrder(db, s.biz, { ...buyer, items: [] }, NOW), 'empty_cart');
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 0 }] }, NOW), 'bad_item');
  err(() => placeOrder(db, s.biz, { ...buyer, phone: '123', items: [{ variantId: sh.id, qty: 1 }] }, NOW), 'bad_phone');
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }], delivery: 'delivery', address: { city: 'ت' } }, NOW), 'bad_address');
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }], delivery: 'delivery', address: { city: 'تهران', line: 'خیابان آزادی', postal: '123' } }, NOW), 'bad_address');
  const other = shop(db, 'other');
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: other.v('شامپو').id, qty: 1 }] }, NOW), 'item_unavailable'); // another shop's product
  apply(db, s.user, [{ op: 'set_shop', delivery: false, pickup: true }], NOW);
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }], delivery: 'delivery', address: { city: 'تهران', line: 'خیابان آزادی ۱' } }, NOW), 'no_delivery');
  db.prepare("UPDATE products SET status='draft' WHERE business_id=?").run(s.id);
  err(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }] }, NOW), 'item_unavailable');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);
});

test('order: not enough stock refuses the whole order and lists what is short; the last item goes to one buyer only', () => {
  const db = openDb(); const s = shop(db);
  const sh = s.v('شامپو'), cr = s.v('کرم');
  assert.throws(() => placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 2 }, { variantId: cr.id, qty: 2 }] }, NOW),
    e => e.code === 'out_of_stock' && e.details.items.length === 1 && e.details.items[0].available === 1);
  assert.equal(s.v('شامپو').reserved, 0); // the hold on the shampoo was rolled back too
  placeOrder(db, s.biz, { ...buyer, items: [{ variantId: cr.id, qty: 1 }] }, NOW);
  err(() => placeOrder(db, s.biz, { name: 'سارا', phone: '09122223344', items: [{ variantId: cr.id, qty: 1 }] }, NOW), 'out_of_stock');
  assert.equal(listOrders(db, s.id).length, 1);
});

test('order status: confirm → ready → completed sells the stock once; cancel gives it back once; wrong moves refused', () => {
  const db = openDb(); const s = shop(db);
  const sh = s.v('شامپو');
  const a = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 2 }] }, NOW).order;
  const b = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }] }, NOW).order;
  err(() => setOrderStatus(db, s.id, a.id, 'completed', { actor: 'owner:1' }), 'bad_transition');
  setOrderStatus(db, s.id, a.id, 'confirmed', { actor: 'owner:1', now: NOW });
  setOrderStatus(db, s.id, a.id, 'ready', { actor: 'staff:2', now: NOW });
  const done = setOrderStatus(db, s.id, a.id, 'completed', { actor: 'staff:2', now: NOW });
  assert.deepEqual(done.events.map(e => e.to), ['pending', 'confirmed', 'ready', 'completed']);
  let v = s.v('شامپو'); assert.equal(v.on_hand, 3); assert.equal(v.reserved, 1);
  setOrderStatus(db, s.id, b.id, 'cancelled', { actor: 'owner:1', now: NOW });
  err(() => setOrderStatus(db, s.id, b.id, 'cancelled', { actor: 'owner:1' }), 'bad_transition');
  v = s.v('شامپو'); assert.equal(v.on_hand, 3); assert.equal(v.reserved, 0);
  assert.deepEqual(db.prepare("SELECT reason FROM stock_movements WHERE variant_id=? AND order_id IS NOT NULL ORDER BY id").all(sh.id).map(r => r.reason), ['reserve', 'reserve', 'sell', 'release']);
  err(() => setOrderStatus(db, s.id, a.id, 'shipped', { actor: 'owner:1' }), 'bad_status');
  const other = shop(db, 'o2');
  err(() => setOrderStatus(db, other.id, a.id, 'cancelled', { actor: 'owner:9' }), 'order_not_found'); // tenant isolation
});

test('order: unconfirmed orders give their stock back after three days; confirmed ones stay', () => {
  const db = openDb(); const s = shop(db);
  const sh = s.v('شامپو');
  const a = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 2 }] }, NOW).order;
  const b = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: sh.id, qty: 1 }] }, NOW).order;
  setOrderStatus(db, s.id, b.id, 'confirmed', { actor: 'owner:1', now: NOW });
  assert.equal(expireOrders(db, NOW + PENDING_TTL_MS - 1000), 0);
  assert.equal(expireOrders(db, NOW + PENDING_TTL_MS + 1000), 1);
  assert.equal(listOrders(db, s.id, { status: 'cancelled' })[0].id, a.id);
  assert.equal(s.v('شامپو').reserved, 1);
});

test('customer link: the token is needed, the phone is partly hidden, only an unconfirmed order can be cancelled', () => {
  const db = openDb(); const s = shop(db);
  const { order, token } = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: s.v('شامپو').id, qty: 1 }] }, NOW);
  err(() => customerOrder(db, order.id, 'f'.repeat(36)), 'order_not_found');
  err(() => customerOrder(db, order.id, undefined), 'order_not_found');
  const v = customerOrder(db, order.id, token);
  assert.equal(v.phone, '+989***233'); assert.equal(v.business.slug, 'shop'); assert.equal(v.events[0].actor, undefined);
  assert.equal(customerCancel(db, order.id, token, NOW).status, 'cancelled');
  const two = placeOrder(db, s.biz, { ...buyer, items: [{ variantId: s.v('شامپو').id, qty: 1 }] }, NOW);
  setOrderStatus(db, s.id, two.order.id, 'confirmed', { actor: 'owner:1', now: NOW });
  err(() => customerCancel(db, two.order.id, two.token, NOW), 'too_late_to_cancel');
});

test('HTTP: storefront orders with Idempotency-Key, SMS to buyer and owner, staff confirms but cannot cancel, services shop refuses', async () => {
  const db = openDb(); const s = shop(db, 'myshop');
  const owner = db.prepare('SELECT phone FROM users WHERE business_id=?').get(s.id).phone;
  createUser(db, { businessId: s.id, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  const salon = seedSalon(db); seedOwner(db, salon, '09121234567', 'pass-12345');
  const sent = [];
  const sms = { name: 'sms', dryRun: true, send: async m => { sent.push(m); return { ok: true }; } };
  const app = createApp({ db, adapters: { sms }, now: () => NOW, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}), ...(o.headers || {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json(), r]; };
  try {
    const [, sf] = await j('/api/b/myshop/storefront');
    assert.deepEqual(sf.ordering, { pickup: true, delivery: true, deliveryFee: 50000 }); assert.equal(sf.otpRequired, false);
    const body = { ...buyer, items: [{ variantId: s.v('شامپو').id, qty: 2 }], delivery: 'pickup' };
    const [s1, r1] = await j('/api/b/myshop/orders', { method: 'POST', body, headers: { 'idempotency-key': 'order-key-0001' } });
    assert.equal(s1, 201); assert.equal(r1.total, 760000); assert.ok(r1.link.startsWith(`/o/${r1.id}?t=`));
    const [s2, r2, res2] = await j('/api/b/myshop/orders', { method: 'POST', body, headers: { 'idempotency-key': 'order-key-0001' } });
    assert.equal(s2, 201); assert.equal(r2.id, r1.id); assert.equal(res2.headers.get('idempotent-replay'), 'true');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);
    assert.equal(sent.length, 2); // one to the buyer (with the link), one to the owner
    assert.ok(sent.find(m => m.to === '+989121112233').body.includes(`https://nobat.example/o/${r1.id}?t=`));
    assert.ok(sent.some(m => m.to === owner));
    const [s3, mine] = await j(`/api/orders/${r1.id}?t=${r1.token}`); assert.equal(s3, 200); assert.equal(mine.total, 760000);
    assert.equal((await fetch(`${base}/o/${r1.id}`)).status, 200);
    const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
    const staff = await login('09127654321');
    const [s4, list] = await j('/api/admin/orders?status=pending', { token: staff }); assert.equal(s4, 200); assert.equal(list.length, 1);
    assert.equal((await j(`/api/admin/orders/${r1.id}/status`, { method: 'POST', token: staff, body: { status: 'confirmed' } }))[0], 200);
    const [s5, e5] = await j(`/api/admin/orders/${r1.id}/status`, { method: 'POST', token: staff, body: { status: 'cancelled' } });
    assert.equal(s5, 403); assert.equal(e5.error, 'owner_only');
    const [s6, e6] = await j('/api/b/leila/orders', { method: 'POST', body: { ...buyer, items: [{ variantId: 1, qty: 1 }] } });
    assert.equal(s6, 409); assert.equal(e6.error, 'ordering_off'); // a salon without the order part
    const salonOwner = await login('09121234567');
    assert.equal((await j(`/api/admin/orders/${r1.id}`, { token: salonOwner }))[0], 404); // another business's order
  } finally { app.server.close(); }
});

test('HTTP: with booking OTP on, an order needs a verified phone', async () => {
  const db = openDb(); const s = shop(db, 'otpshop');
  const app = createApp({ db, adapters: { sms: { name: 'sms', dryRun: true, send: async () => ({ ok: true }) } }, now: () => NOW, bookingOtp: true });
  await new Promise(r => app.server.listen(0, r));
  try {
    const r = await fetch(`http://127.0.0.1:${app.server.address().port}/api/b/otpshop/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...buyer, items: [{ variantId: s.v('شامپو').id, qty: 1 }] }) });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'phone_unverified');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);
  } finally { app.server.close(); }
});

test('migration: a database from before C1b opens and gains the order tables', () => {
  const path = `/tmp/ny-c1b-${process.pid}-${Date.now()}.db`;
  const old = new DatabaseSync(path);
  old.exec(SCHEMA.slice(0, SCHEMA.indexOf('-- Orders (C1b')));
  old.close();
  const db = openDb(path);
  const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  for (const n of ['orders', 'order_items', 'order_events']) assert.ok(t.includes(n), n);
  db.close();
});
