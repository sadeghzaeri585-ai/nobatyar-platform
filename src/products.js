// Products and stock (C1a). The owner's catalogue of goods: products, their variants (size/colour), and a stock ledger.
// Every query is scoped by business_id. Price and stock live on the variant. Stock only changes through adjustStock()
// (and, from C1b, through the order engine), each change writes one stock_movements row in the same transaction.
import { bad, conflict, notFound } from './errors.js';
import { tx } from './db.js';
import { latinDigits } from './text.js';
import { MIN_TOMAN } from './payments/service.js';

export const PRODUCT_STATUSES = ['draft', 'active', 'archived'];
export const MANUAL_REASONS = ['manual', 'correction', 'damaged', 'returned'];
export const MAX_VARIANTS = 30;
const MAX_PRICE = 10_000_000_000, MAX_UNITS = 1_000_000;

/** Accepts 12000, "12000", "۱۲٬۰۰۰" or "12,000"; anything else is NaN. */
export function num(v) {
  if (typeof v === 'number') return v;
  const s = latinDigits(v).replace(/[,٬،\s]/g, '');
  return /^[+-]?\d+$/.test(s) ? Number(s) : NaN;
}
const int = (v, min, max) => { const n = num(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
const text = (v, max) => String(v ?? '').trim().slice(0, max + 1);
const flag = (v, dflt) => (v === undefined || v === null ? dflt : v === true || v === 1 || v === '1' ? 1 : 0);

function cleanVariant(v, i, many) {
  const label = text(v.label, 40), sku = text(v.sku, 40) || null, price = int(v.price_toman ?? v.price, 0, MAX_PRICE);
  if (label.length > 40 || (sku && sku.length > 40)) throw bad('bad_variant', `Variant ${i + 1}: label or SKU too long`);
  if (many && !label) throw bad('bad_variant', `Variant ${i + 1}: a label is needed when there is more than one variant`);
  if (price === null) throw bad('bad_price', `Variant ${i + 1}: price must be a whole number of toman`);
  const out = { id: v.id ? Number(v.id) : 0, label, sku, price, track: flag(v.track_stock ?? v.trackStock, 1), active: flag(v.active, 1) };
  if (!out.id) {
    const init = v.initialStock ?? v.initial_stock ?? 0;
    out.initial = int(init, 0, MAX_UNITS);
    if (out.initial === null) throw bad('bad_quantity', `Variant ${i + 1}: starting stock must be a whole number`);
  }
  return out;
}

function cleanProduct(input) {
  const title = text(input.title, 120), description = text(input.description, 2000);
  if (title.length < 2 || title.length > 120) throw bad('bad_product', 'Title must be 2 to 120 characters');
  if (description.length > 2000) throw bad('bad_product', 'Description is too long');
  const status = input.status ?? 'draft';
  if (!PRODUCT_STATUSES.includes(status)) throw bad('bad_status', 'Unknown product status');
  const list = Array.isArray(input.variants) ? input.variants : [];
  if (!list.length || list.length > MAX_VARIANTS) throw bad('bad_variant', `A product needs 1 to ${MAX_VARIANTS} variants`);
  const variants = list.map((v, i) => cleanVariant(v || {}, i, list.length > 1));
  const labels = variants.filter(v => v.active).map(v => v.label);
  if (new Set(labels).size !== labels.length) throw bad('bad_variant', 'Two variants have the same label');
  const skus = variants.map(v => v.sku).filter(Boolean);
  if (new Set(skus).size !== skus.length) throw bad('duplicate_sku', 'Two variants have the same SKU');
  if (status === 'active') {
    const live = variants.filter(v => v.active);
    if (!live.length) throw bad('nothing_to_sell', 'An active product needs at least one active variant');
    if (live.some(v => v.price < MIN_TOMAN)) throw bad('price_too_low', `Active variants must cost at least ${MIN_TOMAN} toman`);
  }
  return { title, description: description || null, status, variants };
}

const VARIANT_COLS = 'id,label,sku,price_toman,track_stock,on_hand,reserved,active,sort_order';
const shapeVariant = v => ({
  id: v.id, label: v.label, sku: v.sku, price: v.price_toman, trackStock: !!v.track_stock, active: !!v.active,
  onHand: v.on_hand, reserved: v.reserved, available: v.track_stock ? v.on_hand - v.reserved : null,
});

export function getProduct(db, businessId, id) {
  const p = db.prepare('SELECT * FROM products WHERE id=? AND business_id=?').get(Number(id), businessId);
  if (!p) throw notFound('product_not_found', 'Product not found');
  const variants = db.prepare(`SELECT ${VARIANT_COLS} FROM product_variants WHERE product_id=? AND business_id=? ORDER BY sort_order, id`).all(p.id, businessId);
  return { id: p.id, title: p.title, description: p.description, status: p.status, createdBy: p.created_by, createdMs: p.created_ms, updatedMs: p.updated_ms, variants: variants.map(shapeVariant) };
}

/** The business's products, newest first, with their variants. status filters ('draft' | 'active' | 'archived'). */
export function listProducts(db, businessId, { status } = {}) {
  if (status && !PRODUCT_STATUSES.includes(status)) throw bad('bad_status', 'Unknown product status');
  const rows = db.prepare(`SELECT id FROM products WHERE business_id=? ${status ? 'AND status=?' : ''} ORDER BY updated_ms DESC, id DESC LIMIT 500`)
    .all(...(status ? [businessId, status] : [businessId]));
  return rows.map(r => getProduct(db, businessId, r.id));
}

function skuTaken(db, businessId, sku, exceptVariantId) {
  return sku && db.prepare('SELECT 1 FROM product_variants WHERE business_id=? AND sku=? AND id<>?').get(businessId, sku, exceptVariantId || 0);
}

/**
 * Creates (id = 0) or updates a product with its variants. Stock is not changed here except the starting stock of a
 * new variant, which is written to the ledger as 'initial'. A variant left out of an update is switched off, not deleted,
 * so old orders keep pointing at it.
 */
export function saveProduct(db, { businessId, actor, now = Date.now() }, id, input) {
  const p = cleanProduct(input || {});
  return tx(db, () => {
    let pid = Number(id) || 0;
    if (pid) {
      const r = db.prepare('UPDATE products SET title=?,description=?,status=?,updated_ms=? WHERE id=? AND business_id=?').run(p.title, p.description, p.status, now, pid, businessId);
      if (!r.changes) throw notFound('product_not_found', 'Product not found');
    } else {
      pid = Number(db.prepare('INSERT INTO products(business_id,title,description,status,created_by,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?)')
        .run(businessId, p.title, p.description, p.status, actor, now, now).lastInsertRowid);
    }
    const existing = new Map(db.prepare('SELECT id FROM product_variants WHERE product_id=? AND business_id=?').all(pid, businessId).map(v => [v.id, v]));
    const kept = new Set();
    p.variants.forEach((v, i) => {
      if (v.id) {
        if (!existing.has(v.id)) throw notFound('variant_not_found', 'Variant does not belong to this product');
        if (skuTaken(db, businessId, v.sku, v.id)) throw conflict('duplicate_sku', 'Another variant already uses this SKU');
        db.prepare('UPDATE product_variants SET label=?,sku=?,price_toman=?,track_stock=?,active=?,sort_order=? WHERE id=? AND business_id=?')
          .run(v.label, v.sku, v.price, v.track, v.active, i, v.id, businessId);
        kept.add(v.id);
      } else {
        if (skuTaken(db, businessId, v.sku, 0)) throw conflict('duplicate_sku', 'Another variant already uses this SKU');
        const vid = Number(db.prepare('INSERT INTO product_variants(business_id,product_id,label,sku,price_toman,track_stock,on_hand,active,sort_order) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(businessId, pid, v.label, v.sku, v.price, v.track, v.initial, v.active, i).lastInsertRowid);
        if (v.initial) db.prepare("INSERT INTO stock_movements(business_id,variant_id,delta,on_hand_after,reason,actor,created_ms) VALUES(?,?,?,?,'initial',?,?)")
          .run(businessId, vid, v.initial, v.initial, actor, now);
      }
    });
    for (const vid of existing.keys()) if (!kept.has(vid)) db.prepare('UPDATE product_variants SET active=0 WHERE id=? AND business_id=?').run(vid, businessId);
    return getProduct(db, businessId, pid);
  });
}

/**
 * Changes the units in the shop by hand. Give either delta (+5 / -2) or count (the number actually on the shelf).
 * Stock can never go below the units held by unpaid orders. One ledger row per change, in the same transaction.
 */
export function adjustStock(db, { businessId, actor, now = Date.now() }, variantId, input = {}) {
  const reason = input.reason || 'manual';
  if (!MANUAL_REASONS.includes(reason)) throw bad('bad_reason', 'Unknown stock reason');
  const note = text(input.note, 200) || null;
  if (note && note.length > 200) throw bad('bad_note', 'Note is too long');
  const hasCount = input.count !== undefined && input.count !== null && input.count !== '';
  const target = hasCount ? int(input.count, 0, MAX_UNITS) : null;
  const delta0 = hasCount ? null : int(input.delta, -MAX_UNITS, MAX_UNITS);
  if (hasCount ? target === null : (delta0 === null || delta0 === 0)) throw bad('bad_quantity', 'Give a non-zero whole delta or the counted number');
  return tx(db, () => {
    const v = db.prepare('SELECT id,on_hand,reserved,track_stock FROM product_variants WHERE id=? AND business_id=?').get(Number(variantId), businessId);
    if (!v) throw notFound('variant_not_found', 'Variant not found');
    if (!v.track_stock) throw conflict('stock_not_tracked', 'Stock is not tracked for this variant');
    const delta = hasCount ? target - v.on_hand : delta0;
    if (delta === 0) return { variantId: v.id, onHand: v.on_hand, reserved: v.reserved, available: v.on_hand - v.reserved, changed: false };
    const after = v.on_hand + delta;
    if (after < v.reserved) throw conflict('below_reserved', `${v.reserved} units are held by unpaid orders`);
    db.prepare('UPDATE product_variants SET on_hand=? WHERE id=? AND business_id=? AND on_hand=?').run(after, v.id, businessId, v.on_hand);
    db.prepare('INSERT INTO stock_movements(business_id,variant_id,delta,on_hand_after,reason,note,actor,created_ms) VALUES(?,?,?,?,?,?,?,?)')
      .run(businessId, v.id, delta, after, reason, note, actor, now);
    return { variantId: v.id, onHand: after, reserved: v.reserved, available: after - v.reserved, changed: true };
  });
}

/** The newest ledger rows of one variant. */
export function stockHistory(db, businessId, variantId, limit = 50) {
  const v = db.prepare('SELECT id FROM product_variants WHERE id=? AND business_id=?').get(Number(variantId), businessId);
  if (!v) throw notFound('variant_not_found', 'Variant not found');
  return db.prepare('SELECT id,delta,reserved_delta reservedDelta,on_hand_after onHandAfter,reason,note,order_id orderId,actor,created_ms createdMs FROM stock_movements WHERE variant_id=? AND business_id=? ORDER BY id DESC LIMIT ?')
    .all(v.id, businessId, Math.min(Math.max(Number(limit) || 50, 1), 200));
}
