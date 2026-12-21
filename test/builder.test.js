import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, SCHEMA, inTransaction } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { interpret } from '../src/builder/interpret.js';
import { validateOps, preview, apply, snapshot } from '../src/builder/ops.js';
import { publish, unpublish, publicStorefront, storefrontHead } from '../src/storefront.js';
import { getBusiness } from '../src/availability.js';

const NOW = Date.parse('2026-12-21T06:00:00Z');
const err = (fn, code) => assert.throws(fn, e => e.code === code, code);
/** A brand-new business as the builder would start it: no services, no staff, not published. */
function draftBusiness(db, slug = 'new-shop', ownerName = 'رضا') {
  const id = Number(db.prepare("INSERT INTO businesses(slug,name,timezone,status) VALUES(?,?,'Asia/Tehran','draft')").run(slug, 'کسب‌وکار تازه').lastInsertRowid);
  const uid = createUser(db, { businessId: id, phone: `0912${String(id).padStart(7, '0')}`, name: ownerName, password: 'pass-12345', role: 'owner' });
  return { businessId: id, id: uid, role: 'owner' };
}
const BARBER = 'من آرایشگرم، اسم سالنم لیلاست، تهران. کوتاهی مو ۲۰۰ هزار ۴۵ دقیقه، رنگ مو ۸۰۰ هزار و اصلاح ابرو ۱۰۰ هزار. شنبه تا پنجشنبه ۱۰ تا ۸ شب، جمعه تعطیل. رنگ‌ها مشکی و طلایی';

test('interpret: a barber describes the business; missing durations become one question, never a guess', () => {
  const r = interpret(BARBER);
  assert.equal(r.model, 'services');
  const by = op => r.ops.filter(o => o.op === op);
  assert.deepEqual(by('set_profile').map(o => o.name || o.city), ['لیلا', 'تهران']);
  assert.deepEqual(by('set_hours'), [{ op: 'set_hours', days: [6, 0, 1, 2, 3, 4], start: '10:00', end: '20:00' }]);
  assert.deepEqual(by('close_day').map(o => o.weekday), [5]);
  assert.deepEqual(by('set_theme')[0], { op: 'set_theme', primary: 'black', accent: 'gold' });
  assert.deepEqual(by('upsert_service'), [{ op: 'upsert_service', name: 'کوتاهی مو', durationMin: 45, price: 200000 }]);
  assert.deepEqual(r.pending.map(p => [p.name, p.price]), [['رنگ مو', 800000], ['اصلاح ابرو', 100000]]);
  assert.equal(r.questions.length, 1);
  assert.equal(r.summary.length, r.ops.length);
  // The answer fills the pending services in order; one number would fill all.
  const a = interpret('۹۰ دقیقه و ۲۰ دقیقه', { pending: r.pending });
  assert.deepEqual(a.ops, [{ op: 'upsert_service', name: 'رنگ مو', durationMin: 90, price: 800000 }, { op: 'upsert_service', name: 'اصلاح ابرو', durationMin: 20, price: 100000 }]);
  assert.equal(interpret('همه ۳۰ دقیقه', { pending: r.pending }).ops.every(o => o.durationMin === 30), true);
});

test('interpret: shops, wholesale, catalogs, edits by voice, English; the business type changes only from a sentence about the owner', () => {
  const w = interpret('عمده فروش لوازم آرایشی هستم. شامپو ۳۸۰ هزار ۱۲ تا، کرم دست ۱۵۰ هزار');
  assert.equal(w.model, 'wholesale');
  assert.deepEqual(w.ops.filter(o => o.op === 'upsert_product'), [
    { op: 'upsert_product', title: 'شامپو', variants: [{ price: 380000, stock: 12 }] },
    { op: 'upsert_product', title: 'کرم دست', variants: [{ price: 150000 }] }]);
  assert.ok(w.notes.some(n => n.includes('کرم دست'))); // stock not said → said back, not invented
  assert.equal(interpret('من تولید کننده قطعات صنعتی هستم').model, 'catalog');
  assert.equal(interpret('فروشگاه لباس دارم، تی‌شرت ۴۵۰ هزار ۲۰ تا').ops[1].title, 'تی‌شرت');
  assert.deepEqual(interpret('اصلاح ابرو را حذف کن').ops, [{ op: 'remove_service', name: 'اصلاح ابرو' }]);
  assert.deepEqual(interpret('همه قیمت‌ها ۵ درصد بیشتر').ops, [{ op: 'adjust_prices', target: 'all', percent: 5 }]);
  assert.deepEqual(interpret('قیمت خدمات را ۱۰ درصد کم کن').ops, [{ op: 'adjust_prices', target: 'services', percent: -10 }]);
  assert.deepEqual(interpret('جمعه تعطیل').ops, [{ op: 'close_day', weekday: 5 }]);
  assert.deepEqual(interpret('همکارم سارا و مینا').ops.map(o => o.name), ['سارا', 'مینا']);
  assert.deepEqual(interpret('۳۰ درصد بیعانه').ops, [{ op: 'set_deposit', percent: 30 }]);
  assert.deepEqual(interpret('رنگ صفحه را سرمه‌ای کن').ops, [{ op: 'set_theme', primary: 'navy' }]);
  const en = interpret('I am a barber. My shop name is Sharp Cuts. Haircut 200000 toman 30 minutes');
  assert.deepEqual(en.ops, [{ op: 'set_model', model: 'services' }, { op: 'set_profile', name: 'Sharp Cuts' }, { op: 'upsert_service', name: 'Haircut', durationMin: 30, price: 200000 }]);
  const guess = interpret('کوتاهی ۲۰۰، ۴۵ دقیقه');
  assert.equal(guess.ops[0].price, 200000); assert.ok(guess.notes[0].includes('۲۰۰٬۰۰۰')); // "۲۰۰" read as thousands, and said so
  assert.ok(interpret('سلام').questions.length); // nothing understood → a question, no operations
});

test('operations are validated before anything runs: unknown ops, parts not built yet, bad hours, too many', () => {
  err(() => validateOps([]), 'no_ops');
  err(() => validateOps([{ op: 'drop_table' }]), 'unknown_op');
  err(() => validateOps([{ op: 'set_modules', modules: ['cart'] }]), 'module_not_ready'); // no fake checkout
  err(() => validateOps([{ op: 'set_modules', modules: 'booking' }]), 'bad_input');
  err(() => validateOps([{ op: 'set_hours', days: [6], start: '20:00', end: '10:00' }]), 'bad_hours');
  err(() => validateOps([{ op: 'set_hours', days: [9], start: '10:00', end: '12:00' }]), 'bad_hours');
  err(() => validateOps([{ op: 'set_theme', primary: '#ff0000' }]), 'bad_input'); // colours only from the palette
  err(() => validateOps([{ op: 'upsert_service', name: 'x', price: 1000, extra: 1 }]), 'bad_input');
  err(() => validateOps([{ op: 'adjust_prices', target: 'all', percent: 500 }]), 'bad_percent');
  err(() => validateOps(Array.from({ length: 61 }, () => ({ op: 'close_day', weekday: 5 }))), 'too_many_ops');
});

test('preview runs the changes and rolls them back; apply keeps them; a failing change keeps nothing', () => {
  const db = openDb(); const u = draftBusiness(db);
  const ops = [...interpret(BARBER).ops, { op: 'upsert_service', name: 'رنگ مو', durationMin: 90, price: 800000 }];
  const pv = preview(db, u, ops, NOW);
  assert.equal(pv.profile.name, 'لیلا'); assert.equal(pv.services.length, 2); assert.equal(pv.theme.primary, 'black');
  assert.equal(pv.staff[0].name, 'رضا'); // the owner becomes the first team member
  assert.equal(db.prepare('SELECT COUNT(*) n FROM services WHERE business_id=?').get(u.businessId).n, 0); // nothing kept
  assert.equal(db.prepare('SELECT name FROM businesses WHERE id=?').get(u.businessId).name, 'کسب‌وکار تازه');
  assert.equal(inTransaction(db), false);
  // All or nothing: the last change fails (a new service without a duration), so the earlier ones are undone too.
  assert.throws(() => apply(db, u, [...ops, { op: 'upsert_service', name: 'ماساژ', price: 500000 }], NOW), e => e.code === 'missing_duration' && e.details.opIndex === ops.length);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM services WHERE business_id=?').get(u.businessId).n, 0);
  const s = apply(db, u, ops, NOW);
  assert.deepEqual(s.services.map(x => [x.name, x.price, x.durationMin]), [['کوتاهی مو', 200000, 45], ['رنگ مو', 800000, 90]]);
  assert.deepEqual(s.staff[0].services, ['کوتاهی مو', 'رنگ مو']);
  assert.deepEqual(s.staff[0].hours.map(x => x.weekday).sort(), [0, 1, 2, 3, 4, 6]); // Friday closed
  assert.equal(s.status, 'draft'); // saving never publishes
});

test('apply: edits by voice reuse the engine — prices, staff, removal, products, deposit', () => {
  const db = openDb(); const u = draftBusiness(db);
  apply(db, u, [{ op: 'upsert_service', name: 'کوتاهی مو', durationMin: 45, price: 200000 }, { op: 'set_hours', days: [6, 0], start: '10:00', end: '18:00' }], NOW);
  let s = apply(db, u, [{ op: 'add_staff', name: 'سارا' }, { op: 'adjust_prices', target: 'services', percent: 7 }, { op: 'upsert_service', name: 'كوتاهي‌ مو', durationMin: 50 }], NOW);
  assert.equal(s.services[0].price, 214000); assert.equal(s.services[0].durationMin, 50); // same service despite Arabic letters and ZWNJ
  assert.equal(s.staff.length, 2); assert.deepEqual(s.staff[1].hours, s.staff[0].hours); // new staff gets the shop hours and all services
  s = apply(db, u, [{ op: 'set_model', model: 'retail' }, { op: 'upsert_product', title: 'شامپو', variants: [{ price: 380000, stock: 12 }] }, { op: 'set_deposit', percent: 30 }], NOW);
  assert.deepEqual(s.modules, ['products', 'contact']); assert.equal(s.products[0].variants[0].available, 12); assert.equal(s.depositPercent, 30);
  s = apply(db, u, [{ op: 'upsert_product', title: 'شامپو', variants: [{ price: 395000 }] }, { op: 'adjust_prices', target: 'products', percent: -10 }], NOW);
  assert.equal(s.products[0].variants[0].price, 356000); // 395000 * 0.9 = 355500 → nearest 1000
  assert.equal(s.products[0].variants[0].available, 12); // stock untouched by price edits
  err(() => apply(db, u, [{ op: 'remove_service', name: 'ماساژ' }], NOW), 'service_not_found');
});

test('publish needs something usable; a draft is invisible everywhere; taking it offline also unlists it', () => {
  const db = openDb(); const u = draftBusiness(db, 'leila-new');
  err(() => getBusiness(db, 'leila-new'), 'business_not_found');
  err(() => publish(db, u.businessId, NOW), 'nothing_to_publish');
  apply(db, u, [{ op: 'upsert_service', name: 'کوتاهی مو', durationMin: 45, price: 200000 }], NOW);
  err(() => publish(db, u.businessId, NOW), 'nothing_to_publish'); // a service without working hours cannot be booked
  apply(db, u, [{ op: 'set_hours', days: [6], start: '10:00', end: '18:00' }], NOW);
  assert.equal(publish(db, u.businessId, NOW).status, 'live');
  assert.equal(getBusiness(db, 'leila-new').id, u.businessId);
  db.prepare('UPDATE businesses SET listed=1, lat=35.7, lng=51.4 WHERE id=?').run(u.businessId);
  unpublish(db, u.businessId);
  assert.equal(db.prepare('SELECT listed FROM businesses WHERE id=?').get(u.businessId).listed, 0);
  err(() => getBusiness(db, 'leila-new'), 'business_not_found');
  const old = seedSalon(db); // businesses made before the builder stay live
  assert.equal(getBusiness(db, 'leila').id, old);
});

test('public storefront: stock shows as labels, never counts; Open Graph tags are escaped', () => {
  const db = openDb(); const u = draftBusiness(db, 'shop-x');
  apply(db, u, [{ op: 'set_model', model: 'retail' }, { op: 'set_profile', name: 'فروشگاه <b>"x"</b>', city: 'تهران' },
    { op: 'upsert_product', title: 'شامپو', variants: [{ price: 380000, stock: 12 }] }, { op: 'upsert_product', title: 'کرم', variants: [{ price: 150000, stock: 3 }] },
    { op: 'upsert_product', title: 'عطر', variants: [{ price: 900000, stock: 0 }] }], NOW);
  publish(db, u.businessId, NOW);
  const d = publicStorefront(db, getBusiness(db, 'shop-x'));
  assert.deepEqual(d.products.map(p => [p.title, p.variants[0].stock]), [['عطر', 'out'], ['کرم', 'limited'], ['شامپو', 'available']]);
  assert.equal(JSON.stringify(d).includes('"available":12'), false);
  assert.equal(d.bookUrl, null); assert.deepEqual(d.services, []);
  const head = storefrontHead(d, 'https://nobat.example');
  assert.ok(head.includes('og:url" content="https://nobat.example/s/shop-x"'));
  assert.ok(head.includes('&lt;b&gt;&quot;x&quot;&lt;/b&gt;')); assert.equal(head.includes('<b>'), false);
});

test('HTTP: builder is owner-only; interpret → preview → apply → publish → /s/ page; drafts 404; listing a draft is refused', async () => {
  const db = openDb(); const bid = seedSalon(db);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  createUser(db, { businessId: bid, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  const app = createApp({ db, now: () => NOW, baseUrl: 'https://nobat.example' });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return [r.status, d]; };
  const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
  try {
    const owner = await login('09121234567'), staff = await login('09127654321');
    const [s0, e0] = await j('/api/admin/builder/interpret', { method: 'POST', token: staff, body: { text: 'جمعه تعطیل' } });
    assert.equal(s0, 403); assert.equal(e0.error, 'owner_only');
    const [s1, r1] = await j('/api/admin/builder/interpret', { method: 'POST', token: owner, body: { text: 'ماساژ ۵۰۰ هزار ۶۰ دقیقه. رنگ‌ها سبز و طلایی' } });
    assert.equal(s1, 200); assert.equal(r1.model, null); // the business type stays as it is
    const [s2, pv] = await j('/api/admin/builder/preview', { method: 'POST', token: owner, body: { ops: r1.ops } });
    assert.equal(s2, 200); assert.ok(pv.storefront.services.some(x => x.name === 'ماساژ')); assert.equal(pv.summary.length, r1.ops.length);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM services WHERE name='ماساژ'").get().n, 0);
    const [s3] = await j('/api/admin/builder/apply', { method: 'POST', token: owner, body: { ops: r1.ops } });
    assert.equal(s3, 200);
    assert.equal(db.prepare("SELECT tool, outcome FROM agent_events WHERE tool='builder_apply'").get().outcome, 'ok');
    const [, sf] = await j('/api/admin/storefront', { token: owner });
    assert.equal(sf.url, 'https://nobat.example/s/leila'); assert.equal(sf.live, true); assert.ok(sf.share.whatsapp.startsWith('https://wa.me/?text='));
    const page = await fetch(base + '/s/leila'); const html = await page.text();
    assert.equal(page.status, 200); assert.ok(html.includes('<meta property="og:title" content="سالن لیلا">')); assert.equal(html.includes('<!--OG-->'), false);
    const [, pub] = await j('/api/b/leila/storefront');
    assert.equal(pub.theme.primary, '#2E7D4F'); assert.equal(pub.bookUrl, '/book/leila');
    assert.equal((await j('/api/admin/storefront/unpublish', { method: 'POST', token: owner, body: {} }))[0], 200);
    assert.equal((await fetch(base + '/s/leila')).status, 404);
    assert.equal((await j('/api/b/leila/info'))[0], 404);
    const [s4, e4] = await j('/api/admin/settings', { method: 'POST', token: owner, body: { listed: true, lat: 35.7, lng: 51.4 } });
    assert.equal(s4, 400); assert.equal(e4.error, 'publish_first');
    assert.equal((await j('/api/admin/storefront/publish', { method: 'POST', token: staff, body: {} }))[0], 403);
    assert.equal((await j('/api/admin/storefront/publish', { method: 'POST', token: owner, body: {} }))[0], 200);
    assert.equal((await fetch(base + '/s/leila')).status, 200);
    assert.equal((await fetch(base + '/s/nobody')).status, 404);
  } finally { app.server.close(); }
});

test('migration: a database from before the builder opens, gains status/storefront, and its businesses stay live', () => {
  const path = join(tmpdir(), `ny-v1-${process.pid}-${Date.now()}.db`);
  const old = new DatabaseSync(path);
  old.exec(SCHEMA);
  old.exec("INSERT INTO businesses(id,slug,name,timezone) VALUES(5,'old','قدیمی','Asia/Tehran')");
  old.close();
  const db = openDb(path);
  assert.equal(db.prepare('SELECT status FROM businesses WHERE id=5').get().status, 'live');
  assert.equal(getBusiness(db, 'old').id, 5);
  assert.equal(snapshot(db, 5).model, 'services');
  db.close();
});
