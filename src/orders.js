// Online orders (C1b, pay-later version): a customer orders from a storefront, the stock is held at once, the owner confirms
// and hands it over; the customer pays in person or on delivery. No money moves through Nobatyar in this version.
// Prices and totals are read from the database, never from the request. Every status change is one conditional UPDATE inside
// a transaction plus an order_events row, so two clicks can never move an order twice or release stock twice.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { AppError, bad, conflict, notFound } from './errors.js';
import { tx } from './db.js';
import { normalizePhone } from './phone.js';
import { latinDigits } from './text.js';

export const ORDER_STATUSES = ['pending', 'confirmed', 'ready', 'completed', 'cancelled'];
/** Allowed moves. 'ready' = packed for pickup or sent for delivery. */
const NEXT = { pending: ['confirmed', 'cancelled'], confirmed: ['ready', 'cancelled'], ready: ['completed', 'cancelled'], completed: [], cancelled: [] };
export const PENDING_TTL_MS = 72 * 3600_000; // an order nobody confirms gives its stock back after three days
export const MAX_LINES = 30, MAX_QTY = 1000;
const sha = t => createHash('sha256').update(t).digest('hex');

/** Shop settings live in businesses.storefront.shop: pickup / delivery and a flat delivery fee in toman. */
export function shopSettings(db, businessId) {
  let sf = {};
  try { sf = JSON.parse(db.prepare('SELECT storefront FROM businesses WHERE id=?').get(businessId)?.storefront || '{}'); } catch { sf = {}; }
  const s = sf.shop || {};
  const pickup = s.pickup !== false, delivery = !!s.delivery;
  return { pickup: pickup || !delivery, delivery, deliveryFee: Number.isInteger(s.deliveryFee) && s.deliveryFee >= 0 ? s.deliveryFee : 0 };
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
function cleanAddress(a = {}) {
  const city = clean(a.city, 60), line = clean(a.line, 300), postal = latinDigits(clean(a.postal, 20)).replace(/\D/g, '');
  if (city.length < 2 || line.length < 5) throw bad('bad_address', 'City and address are needed for delivery');
  if (postal && postal.length !== 10) throw bad('bad_address', 'Postal code has 10 digits');
  return { city, line, postal: postal || null };
}

/**
 * Places an order. items: [{variantId, qty}]. Stock is held (reserved) for each tracked variant in the same transaction;
 * if any line cannot be held the whole order is refused with the lines that are short.
 */
export function placeOrder(db, business, input, now = Date.now()) {
  const name = clean(input.name, 60), phone = normalizePhone(latinDigits(input.phone ?? ''));
  if (name.length < 2) throw bad('bad_name', 'Name is required');
  if (!phone) throw bad('bad_phone', 'Mobile number is not valid');
  const lines = Array.isArray(input.items) ? input.items : [];
  if (!lines.length || lines.length > MAX_LINES) throw bad('empty_cart', 'The cart is empty');
  const qtyBy = new Map();
  for (const l of lines) {
    const id = Number(l?.variantId), q = Number(latinDigits(l?.qty ?? ''));
    if (!Number.isInteger(id) || !Number.isInteger(q) || q < 1 || q > MAX_QTY) throw bad('bad_item', 'Each item needs a product and a quantity of 1 or more');
    qtyBy.set(id, (qtyBy.get(id) || 0) + q);
  }
  const shop = shopSettings(db, business.id);
  const method = input.delivery === 'delivery' ? 'delivery' : 'pickup';
  if (method === 'delivery' && !shop.delivery) throw bad('no_delivery', 'This shop does not deliver; choose pickup');
  if (method === 'pickup' && !shop.pickup) throw bad('no_pickup', 'This shop only delivers');
  const address = method === 'delivery' ? cleanAddress(input.address) : null;
  const note = clean(input.note, 300) || null;
  const token = randomBytes(18).toString('hex');
  return tx(db, () => {
    const short = [], rows = [];
    for (const [vid, qty] of qtyBy) {
      const v = db.prepare(`SELECT v.*, p.title, p.status pstatus FROM product_variants v JOIN products p ON p.id=v.product_id
        WHERE v.id=? AND v.business_id=? AND v.active=1`).get(vid, business.id);
      if (!v || v.pstatus !== 'active') throw bad('item_unavailable', 'One of the products is no longer for sale');
      if (v.track_stock) {
        const r = db.prepare('UPDATE product_variants SET reserved=reserved+? WHERE id=? AND business_id=? AND on_hand-reserved>=?').run(qty, vid, business.id, qty);
        if (!r.changes) { short.push({ variantId: vid, title: v.title, label: v.label, available: Math.max(0, v.on_hand - v.reserved) }); continue; }
      }
      rows.push({ v, qty });
    }
    if (short.length) throw new AppError(409, 'out_of_stock', 'Some items do not have enough stock', { items: short }); // rolls back the holds above
    db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?) ON CONFLICT(business_id,phone) DO UPDATE SET name=excluded.name').run(business.id, phone, name);
    const customerId = db.prepare('SELECT id FROM customers WHERE business_id=? AND phone=?').get(business.id, phone).id;
    const subtotal = rows.reduce((s, r) => s + r.v.price_toman * r.qty, 0);
    const fee = method === 'delivery' ? shop.deliveryFee : 0;
    const id = Number(db.prepare(`INSERT INTO orders(business_id,customer_id,token_hash,status,channel,delivery,address,note,subtotal_toman,delivery_toman,total_toman,payment,created_ms,updated_ms)
      VALUES(?,?,?,'pending',?,?,?,?,?,?,?,'on_delivery',?,?)`).run(business.id, customerId, sha(token), clean(input.channel, 20) || 'web', method,
      address ? JSON.stringify(address) : null, note, subtotal, fee, subtotal + fee, now, now).lastInsertRowid);
    for (const r of rows) {
      db.prepare('INSERT INTO order_items(business_id,order_id,variant_id,title,label,unit_price_toman,qty,line_total_toman) VALUES(?,?,?,?,?,?,?,?)')
        .run(business.id, id, r.v.id, r.v.title, r.v.label, r.v.price_toman, r.qty, r.v.price_toman * r.qty);
      if (r.v.track_stock) db.prepare("INSERT INTO stock_movements(business_id,variant_id,delta,reserved_delta,on_hand_after,reason,order_id,actor,created_ms) VALUES(?,?,0,?,?,'reserve',?,?,?)")
        .run(business.id, r.v.id, r.qty, r.v.on_hand, id, 'customer', now);
    }
    db.prepare("INSERT INTO order_events(business_id,order_id,from_status,to_status,actor,created_ms) VALUES(?,?,NULL,'pending','customer',?)").run(business.id, id, now);
    return { order: orderView(db, business.id, id), token };
  });
}

/** Releases (cancel) or sells (completed) the held stock of an order. Call inside the transaction that moved the status. */
function settleStock(db, businessId, orderId, sell, actor, now) {
  for (const it of db.prepare('SELECT variant_id, qty FROM order_items WHERE order_id=? AND business_id=?').all(orderId, businessId)) {
    const v = db.prepare('SELECT track_stock, on_hand FROM product_variants WHERE id=? AND business_id=?').get(it.variant_id, businessId);
    if (!v?.track_stock) continue;
    if (sell) db.prepare('UPDATE product_variants SET on_hand=on_hand-?, reserved=reserved-? WHERE id=? AND business_id=?').run(it.qty, it.qty, it.variant_id, businessId);
    else db.prepare('UPDATE product_variants SET reserved=reserved-? WHERE id=? AND business_id=?').run(it.qty, it.variant_id, businessId);
    db.prepare('INSERT INTO stock_movements(business_id,variant_id,delta,reserved_delta,on_hand_after,reason,order_id,actor,created_ms) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(businessId, it.variant_id, sell ? -it.qty : 0, -it.qty, sell ? v.on_hand - it.qty : v.on_hand, sell ? 'sell' : 'release', orderId, actor, now);
  }
}

/** Moves an order to a new status if that move is allowed from where it is now. Exactly one caller wins a race. */
export function setOrderStatus(db, businessId, orderId, to, { actor, note = null, now = Date.now() } = {}) {
  if (!ORDER_STATUSES.includes(to)) throw bad('bad_status', 'Unknown order status');
  return tx(db, () => {
    const o = db.prepare('SELECT id, status FROM orders WHERE id=? AND business_id=?').get(Number(orderId), businessId);
    if (!o) throw notFound('order_not_found', 'Order not found');
    if (!NEXT[o.status].includes(to)) throw conflict('bad_transition', `An order that is ${o.status} cannot become ${to}`);
    const r = db.prepare('UPDATE orders SET status=?, updated_ms=? WHERE id=? AND business_id=? AND status=?').run(to, now, o.id, businessId, o.status);
    if (!r.changes) throw conflict('bad_transition', 'The order changed meanwhile');
    if (to === 'cancelled') settleStock(db, businessId, o.id, false, actor, now);
    if (to === 'completed') settleStock(db, businessId, o.id, true, actor, now);
    db.prepare('INSERT INTO order_events(business_id,order_id,from_status,to_status,actor,note,created_ms) VALUES(?,?,?,?,?,?,?)').run(businessId, o.id, o.status, to, actor, clean(note, 200) || null, now);
    return orderView(db, businessId, o.id);
  });
}

/** Orders still pending after PENDING_TTL_MS are cancelled and give their stock back. Runs with the reminders. */
export function expireOrders(db, now = Date.now(), ttl = PENDING_TTL_MS) {
  const old = db.prepare("SELECT id, business_id FROM orders WHERE status='pending' AND created_ms<?").all(now - ttl);
  for (const o of old) { try { setOrderStatus(db, o.business_id, o.id, 'cancelled', { actor: 'system', note: 'تأیید نشد', now }); } catch (e) { if (e.code !== 'bad_transition') throw e; } }
  return old.length;
}

export function orderView(db, businessId, id) {
  const o = db.prepare(`SELECT o.*, c.name customer, c.phone FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=? AND o.business_id=?`).get(Number(id), businessId);
  if (!o) throw notFound('order_not_found', 'Order not found');
  return {
    id: o.id, status: o.status, customer: o.customer, phone: o.phone, delivery: o.delivery, address: o.address ? JSON.parse(o.address) : null, note: o.note,
    subtotal: o.subtotal_toman, deliveryFee: o.delivery_toman, total: o.total_toman, payment: o.payment, createdMs: o.created_ms, updatedMs: o.updated_ms,
    items: db.prepare('SELECT variant_id variantId, title, label, unit_price_toman price, qty, line_total_toman total FROM order_items WHERE order_id=? AND business_id=? ORDER BY id').all(o.id, businessId),
    events: db.prepare('SELECT from_status "from", to_status "to", actor, note, created_ms at FROM order_events WHERE order_id=? AND business_id=? ORDER BY id').all(o.id, businessId),
  };
}

/** The customer's view through the secret link: no other customer's data, the phone partly hidden. */
export function customerOrder(db, id, token) {
  const o = db.prepare('SELECT id, business_id, token_hash FROM orders WHERE id=?').get(Number(id));
  const ok = o && typeof token === 'string' && /^[a-f0-9]{36}$/.test(token) && timingSafeEqual(Buffer.from(sha(token)), Buffer.from(o.token_hash));
  if (!ok) throw notFound('order_not_found', 'Order not found');
  const v = orderView(db, o.business_id, o.id);
  const b = db.prepare('SELECT slug, name, phone, whatsapp FROM businesses WHERE id=?').get(o.business_id);
  return { ...v, phone: v.phone.slice(0, 4) + '***' + v.phone.slice(-3), events: v.events.map(e => ({ to: e.to, at: e.at })), business: b };
}
export function customerCancel(db, id, token, now = Date.now()) {
  const o = customerOrder(db, id, token);
  if (o.status !== 'pending') throw conflict('too_late_to_cancel', 'Only an order that is not confirmed yet can be cancelled here');
  setOrderStatus(db, db.prepare('SELECT business_id FROM orders WHERE id=?').get(o.id).business_id, o.id, 'cancelled', { actor: 'customer', now });
  return customerOrder(db, id, token);
}

export function listOrders(db, businessId, { status } = {}) {
  if (status && !ORDER_STATUSES.includes(status)) throw bad('bad_status', 'Unknown order status');
  return db.prepare(`SELECT o.id FROM orders o WHERE o.business_id=? ${status ? 'AND o.status=?' : ''} ORDER BY o.id DESC LIMIT 200`)
    .all(...(status ? [businessId, status] : [businessId])).map(r => orderView(db, businessId, r.id));
}
