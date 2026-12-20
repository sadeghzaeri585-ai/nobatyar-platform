// Business builder (V1): the typed operations that voice, text, the panel and (later) an AI model all produce.
// An operation is data, never code: each one is validated against its schema and then carried out by the existing engine
// functions (services, staff, settings, products). preview() runs the operations inside a real transaction, reads the
// resulting storefront and rolls everything back; apply() runs the same operations and commits. All or nothing.
import { bad, conflict } from '../errors.js';
import { tx } from '../db.js';
import { validate } from '../agents/registry.js';
import { faNorm } from '../text.js';
import { adminSaveService, adminSaveStaff, adminSaveSettings } from '../admin.js';
import { saveProduct, listProducts } from '../products.js';
import { MIN_TOMAN } from '../payments/service.js';

export const MODELS = ['services', 'retail', 'wholesale', 'catalog'];
/** ready=false means the part is designed but not built yet: the builder says so and never switches it on. */
export const MODULES = {
  booking: { ready: true, label: 'رزرو نوبت' },
  products: { ready: true, label: 'کاتالوگ محصولات' },
  contact: { ready: true, label: 'تماس و پیام' },
  cart: { ready: true, label: 'سفارش آنلاین (پرداخت حضوری یا هنگام تحویل)' },
  wholesale: { ready: false, label: 'حداقل سفارش و قیمت عمده' },
  quotes: { ready: false, label: 'درخواست پیش‌فاکتور' },
};
export const MODEL_MODULES = { services: ['booking', 'contact'], retail: ['products', 'cart', 'contact'], wholesale: ['products', 'cart', 'contact'], catalog: ['products', 'contact'] };
export const PALETTE = {
  black: '#16181D', gold: '#B8912F', white: '#FFFFFF', teal: '#1F7A75', navy: '#1E3A5F', blue: '#2563EB', green: '#2E7D4F',
  purple: '#6B4C9A', pink: '#D14A7C', red: '#B83A3A', orange: '#D9752B', brown: '#7B4F2C', gray: '#5F6670', beige: '#D8C3A5',
};
const COLORS = Object.keys(PALETTE);
const HHMM = '^([01][0-9]|2[0-3]):[0-5][0-9]$';
const name60 = { type: 'string', maxLength: 60 };
const price = { type: 'integer', minimum: 0 };

export const OP_SCHEMAS = {
  set_model: { type: 'object', required: ['model'], additionalProperties: false, properties: { op: { type: 'string' }, model: { type: 'string', enum: MODELS } } },
  set_modules: { type: 'object', required: ['modules'], additionalProperties: false, properties: { op: { type: 'string' }, modules: { type: 'array' } } },
  set_profile: { type: 'object', additionalProperties: false, properties: { op: { type: 'string' }, name: name60, about: { type: 'string', maxLength: 600 }, city: name60, phone: { type: 'string', maxLength: 20 } } },
  set_theme: { type: 'object', additionalProperties: false, properties: { op: { type: 'string' }, primary: { type: 'string', enum: COLORS }, accent: { type: 'string', enum: COLORS } } },
  upsert_service: { type: 'object', required: ['name'], additionalProperties: false, properties: { op: { type: 'string' }, name: name60, durationMin: { type: 'integer', minimum: 5 }, price } },
  remove_service: { type: 'object', required: ['name'], additionalProperties: false, properties: { op: { type: 'string' }, name: name60 } },
  set_hours: { type: 'object', required: ['days', 'start', 'end'], additionalProperties: false, properties: { op: { type: 'string' }, days: { type: 'array' }, start: { type: 'string', pattern: HHMM }, end: { type: 'string', pattern: HHMM } } },
  close_day: { type: 'object', required: ['weekday'], additionalProperties: false, properties: { op: { type: 'string' }, weekday: { type: 'integer', minimum: 0 } } },
  add_staff: { type: 'object', required: ['name'], additionalProperties: false, properties: { op: { type: 'string' }, name: name60 } },
  upsert_product: { type: 'object', required: ['title', 'variants'], additionalProperties: false, properties: { op: { type: 'string' }, title: { type: 'string', maxLength: 120 }, variants: { type: 'array' } } },
  adjust_prices: { type: 'object', required: ['target', 'percent'], additionalProperties: false, properties: { op: { type: 'string' }, target: { type: 'string', enum: ['services', 'products', 'all'] }, percent: { type: 'integer', minimum: -90 } } },
  set_shop: { type: 'object', additionalProperties: false, properties: { op: { type: 'string' }, pickup: { type: 'boolean' }, delivery: { type: 'boolean' }, deliveryFee: price } },
  set_deposit: { type: 'object', required: ['percent'], additionalProperties: false, properties: { op: { type: 'string' }, percent: { type: 'integer', minimum: 0 } } },
};
export const MAX_OPS = 60;

const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const same = (a, b) => faNorm(a) === faNorm(b);
const round1000 = n => (n <= 0 ? 0 : Math.max(MIN_TOMAN, Math.round(n / 1000) * 1000));

/** Checks every operation before anything runs. Unknown operations and parts that are not built yet are refused. */
export function validateOps(ops) {
  if (!Array.isArray(ops) || !ops.length) throw bad('no_ops', 'Nothing to do');
  if (ops.length > MAX_OPS) throw bad('too_many_ops', `At most ${MAX_OPS} changes at once`);
  ops.forEach((o, i) => {
    const schema = o && OP_SCHEMAS[o.op];
    if (!schema) throw bad('unknown_op', `Change ${i + 1} is not something the builder can do`);
    validate(schema, o, `ops[${i}]`);
    for (const k of ['modules', 'days', 'variants']) if (k in schema.properties && o[k] !== undefined && !Array.isArray(o[k])) throw bad('bad_input', `ops[${i}].${k} must be a list`);
    if (o.op === 'set_modules') for (const m of o.modules) {
      if (!MODULES[m]) throw bad('unknown_module', `Unknown part: ${m}`);
      if (!MODULES[m].ready) throw bad('module_not_ready', `«${MODULES[m].label}» is not available yet`);
    }
    if (o.op === 'set_hours') {
      if (!o.days.length || o.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw bad('bad_hours', 'Days must be 0-6');
      if (toMin(o.end) <= toMin(o.start)) throw bad('bad_hours', 'Closing time must be after opening time');
    }
    if (o.op === 'close_day' && o.weekday > 6) throw bad('bad_hours', 'Weekday must be 0-6');
    if (o.op === 'adjust_prices' && (o.percent === 0 || o.percent > 200)) throw bad('bad_percent', 'Percent must be between -90 and 200, not 0');
    if (o.op === 'set_deposit' && o.percent > 100) throw bad('bad_percent', 'Deposit is 0-100 percent');
    if (o.op === 'upsert_product') {
      if (!o.variants.length || o.variants.length > 30) throw bad('bad_variant', 'A product needs 1 to 30 variants');
      for (const v of o.variants) validate({ type: 'object', required: ['price'], additionalProperties: false, properties: { label: { type: 'string', maxLength: 40 }, price, stock: { type: 'integer', minimum: 0 } } }, v, `ops[${i}].variants`);
    }
  });
}

function storefront(db, businessId) {
  const b = db.prepare('SELECT storefront FROM businesses WHERE id=?').get(businessId);
  let sf = {};
  try { sf = b?.storefront ? JSON.parse(b.storefront) : {}; } catch { sf = {}; }
  return { model: MODELS.includes(sf.model) ? sf.model : 'services', modules: Array.isArray(sf.modules) ? sf.modules : null, theme: sf.theme || {}, shop: sf.shop || {} };
}
function saveStorefront(db, businessId, sf) {
  db.prepare('UPDATE businesses SET storefront=? WHERE id=?').run(JSON.stringify(sf), businessId);
}
const staffRows = (db, businessId) => db.prepare('SELECT id, name, active FROM staff WHERE business_id=? AND active=1 ORDER BY id').all(businessId).map(s => ({
  ...s,
  serviceIds: db.prepare('SELECT service_id FROM staff_services WHERE staff_id=?').all(s.id).map(r => r.service_id),
  hours: db.prepare('SELECT weekday, start_min, end_min FROM working_hours WHERE staff_id=?').all(s.id),
}));
/** The first service or opening hours need someone to do the work: the owner becomes the first team member. */
function ensureStaff(db, user) {
  const rows = staffRows(db, user.businessId);
  if (rows.length) return rows;
  const owner = db.prepare('SELECT name FROM users WHERE id=?').get(user.id)?.name || 'مدیر';
  adminSaveStaff(db, user, 0, { name: owner.length >= 2 ? owner : 'مدیر', serviceIds: [], hours: [] });
  return staffRows(db, user.businessId);
}
const saveStaffRow = (db, user, s, patch) => adminSaveStaff(db, user, s.id, { name: s.name, active: true, serviceIds: s.serviceIds, hours: s.hours, ...patch });

function run(db, user, o, now) {
  const bid = user.businessId;
  switch (o.op) {
    case 'set_model': {
      const sf = storefront(db, bid);
      saveStorefront(db, bid, { ...sf, model: o.model, modules: MODEL_MODULES[o.model] });
      return;
    }
    case 'set_modules': { const sf = storefront(db, bid); saveStorefront(db, bid, { ...sf, modules: [...new Set(o.modules)] }); return; }
    case 'set_theme': { const sf = storefront(db, bid); saveStorefront(db, bid, { ...sf, theme: { ...sf.theme, ...(o.primary && { primary: o.primary }), ...(o.accent && { accent: o.accent }) } }); return; }
    case 'set_profile': {
      if (o.name !== undefined) {
        const n = o.name.trim();
        if (n.length < 2) throw bad('bad_name', 'Business name is too short');
        db.prepare('UPDATE businesses SET name=? WHERE id=?').run(n, bid);
      }
      const prof = {};
      for (const k of ['about', 'city', 'phone']) if (o[k] !== undefined) prof[k] = o[k];
      if (Object.keys(prof).length) adminSaveSettings(db, user, prof);
      return;
    }
    case 'set_deposit': adminSaveSettings(db, user, { depositPercent: o.percent }); return;
    case 'set_shop': {
      const sf = storefront(db, bid), shop = { ...(sf.shop || {}) };
      for (const k of ['pickup', 'delivery', 'deliveryFee']) if (o[k] !== undefined) shop[k] = o[k];
      if (shop.pickup === false && !shop.delivery) throw bad('no_handover', 'Keep pickup or delivery switched on');
      saveStorefront(db, bid, { ...sf, shop });
      return;
    }
    case 'upsert_service': {
      const cur = db.prepare('SELECT * FROM services WHERE business_id=?').all(bid).find(s => same(s.name, o.name));
      if (cur) {
        adminSaveService(db, user, cur.id, { name: cur.name, duration_min: o.durationMin ?? cur.duration_min, price: o.price ?? cur.price, active: true });
        return;
      }
      if (o.durationMin === undefined) throw bad('missing_duration', `How long does «${o.name}» take?`);
      if (o.price === undefined) throw bad('missing_price', `What is the price of «${o.name}»?`);
      const { id } = adminSaveService(db, user, 0, { name: o.name.trim(), duration_min: o.durationMin, price: o.price, active: true });
      for (const s of ensureStaff(db, user)) saveStaffRow(db, user, s, { serviceIds: [...s.serviceIds, id] }); // everyone can do a new service
      return;
    }
    case 'remove_service': {
      const cur = db.prepare('SELECT * FROM services WHERE business_id=? AND active=1').all(bid).find(s => same(s.name, o.name));
      if (!cur) throw bad('service_not_found', `There is no service called «${o.name}»`);
      adminSaveService(db, user, cur.id, { name: cur.name, duration_min: cur.duration_min, price: cur.price, active: false });
      return;
    }
    case 'set_hours': {
      const days = new Set(o.days), add = [...days].map(d => ({ weekday: d, start_min: toMin(o.start), end_min: toMin(o.end) }));
      for (const s of ensureStaff(db, user)) saveStaffRow(db, user, s, { hours: [...s.hours.filter(h => !days.has(h.weekday)), ...add] });
      return;
    }
    case 'close_day':
      for (const s of staffRows(db, bid)) saveStaffRow(db, user, s, { hours: s.hours.filter(h => h.weekday !== o.weekday) });
      return;
    case 'add_staff': {
      const rows = staffRows(db, bid);
      if (rows.some(s => same(s.name, o.name))) return; // already on the team
      const first = rows[0];
      const all = db.prepare('SELECT id FROM services WHERE business_id=? AND active=1').all(bid).map(r => r.id);
      adminSaveStaff(db, user, 0, { name: o.name.trim(), serviceIds: all, hours: first ? first.hours : [] });
      return;
    }
    case 'upsert_product': {
      const ctx = { businessId: bid, actor: `owner:${user.id}`, now };
      const cur = listProducts(db, bid).find(p => same(p.title, o.title));
      if (!cur) {
        const live = o.variants.every(v => v.price >= MIN_TOMAN);
        saveProduct(db, ctx, 0, { title: o.title, status: live ? 'active' : 'draft', variants: o.variants.map(v => ({ label: v.label || '', price: v.price, initialStock: v.stock ?? 0 })) });
        return;
      }
      const variants = cur.variants.map(v => ({ id: v.id, label: v.label, sku: v.sku, price: v.price, trackStock: v.trackStock, active: v.active }));
      for (const nv of o.variants) {
        const hit = variants.find(v => same(v.label, nv.label || ''));
        if (hit) { hit.price = nv.price; hit.active = true; } else variants.push({ label: nv.label || '', price: nv.price, initialStock: nv.stock ?? 0 });
      }
      saveProduct(db, ctx, cur.id, { title: cur.title, description: cur.description, status: cur.status, variants });
      return;
    }
    case 'adjust_prices': {
      const f = 1 + o.percent / 100;
      if (o.target !== 'products') for (const s of db.prepare('SELECT * FROM services WHERE business_id=? AND active=1').all(bid))
        adminSaveService(db, user, s.id, { name: s.name, duration_min: s.duration_min, price: round1000(s.price * f), active: true });
      if (o.target !== 'services') for (const p of listProducts(db, bid).filter(p => p.status !== 'archived'))
        saveProduct(db, { businessId: bid, actor: `owner:${user.id}`, now }, p.id, { title: p.title, description: p.description, status: p.status,
          variants: p.variants.map(v => ({ id: v.id, label: v.label, sku: v.sku, price: round1000(v.price * f), trackStock: v.trackStock, active: v.active })) });
      return;
    }
    default: throw bad('unknown_op', 'Unknown change');
  }
}

/** The storefront as a customer would get it, plus the settings the owner can change. Read-only. */
export function snapshot(db, businessId) {
  const b = db.prepare('SELECT id, slug, name, about, city, phone, whatsapp, deposit_percent, status, published_ms FROM businesses WHERE id=?').get(businessId);
  const sf = storefront(db, businessId);
  const modules = sf.modules || MODEL_MODULES[sf.model];
  const services = db.prepare('SELECT id, name, duration_min durationMin, price FROM services WHERE business_id=? AND active=1 ORDER BY id').all(businessId);
  const staff = staffRows(db, businessId).map(s => ({ name: s.name, services: services.filter(x => s.serviceIds.includes(x.id)).map(x => x.name), hours: s.hours.map(h => ({ weekday: h.weekday, start: `${String(Math.floor(h.start_min / 60)).padStart(2, '0')}:${String(h.start_min % 60).padStart(2, '0')}`, end: `${String(Math.floor(h.end_min / 60)).padStart(2, '0')}:${String(h.end_min % 60).padStart(2, '0')}` })).sort((x, y) => x.weekday - y.weekday || x.start.localeCompare(y.start)) }));
  const products = modules.includes('products') ? listProducts(db, businessId, { status: 'active' }).map(p => ({ title: p.title, variants: p.variants.filter(v => v.active).map(v => ({ label: v.label, price: v.price, available: v.available })) })) : [];
  return {
    slug: b.slug, status: b.status, publishedMs: b.published_ms, model: sf.model, modules,
    theme: { primary: sf.theme.primary || 'teal', accent: sf.theme.accent || 'gold', colors: { primary: PALETTE[sf.theme.primary || 'teal'], accent: PALETTE[sf.theme.accent || 'gold'] } },
    profile: { name: b.name, about: b.about || '', city: b.city || '', phone: b.phone || '', whatsapp: b.whatsapp || '' },
    depositPercent: b.deposit_percent, services: modules.includes('booking') ? services : [], staff, products,
    shop: { pickup: sf.shop.pickup !== false || !sf.shop.delivery, delivery: !!sf.shop.delivery, deliveryFee: Number.isInteger(sf.shop.deliveryFee) ? sf.shop.deliveryFee : 0 },
  };
}

function runAll(db, user, ops, now) {
  ops.forEach((o, i) => {
    try { run(db, user, o, now); }
    catch (e) { if (e.status) { e.details = { ...(e.details || {}), opIndex: i, op: o.op }; } throw e; }
  });
}

/** Runs the operations for real inside a transaction, reads the result, and rolls everything back. */
export function preview(db, user, ops, now = Date.now()) {
  validateOps(ops);
  if (db.isTransaction) throw conflict('busy', 'Try again');
  db.exec('BEGIN IMMEDIATE');
  try { runAll(db, user, ops, now); return snapshot(db, user.businessId); }
  finally { db.exec('ROLLBACK'); }
}

/** Runs the operations and keeps them: all of them or none. */
export function apply(db, user, ops, now = Date.now()) {
  validateOps(ops);
  tx(db, () => runAll(db, user, ops, now));
  return snapshot(db, user.businessId);
}
