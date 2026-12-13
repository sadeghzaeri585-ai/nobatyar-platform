// Demo server for trying the product locally: in-memory database, fake history, fake marketplace, sample reviews, mock gateway.
// Never touches nobatyar.db. Run: npm run demo  (port 3001, or DEMO_PORT)
// Logins (demo only): owner 09120000000 / demo-pass-2026 at /panel; moderator 09350000000 / demo-admin-pass-2026 at /platform.
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb } from './db.js';
import { backfillBusinessCategories } from './catalog.js';
import { seedSalon, seedOwner } from './seed.js';
import { createApp, mapConfigFromEnv, smsFromEnv } from './server.js';
import { defaultAdapters } from './channels/index.js';
import { makeMockGateway } from './payments/zarinpal.js';
import { localToUtcMs, utcMsToLocal } from './time.js';
import { createPlatformAdmin } from './platform.js';
import { submitReview, ownerReply, reportReview } from './reviews.js';

const DEMO_BIZ = [
  ['nil', 'ناخن نیل', 'nails', 35.7006, 51.4012, 'تهران', 'خیابان شریعتی', 10, 21, [['مانیکور ژل', 60, 450000], ['کاشت ناخن', 120, 1200000], ['پدیکور', 60, 520000]], [5, 5, 4, 5, 4, 5, 5, 3]],
  ['derma', 'کلینیک پوست درما', 'clinic', 35.7741, 51.4185, 'تهران', 'میدان ونک، خیابان ملاصدرا', 9, 20, [['پاکسازی پوست', 60, 950000], ['مزوتراپی', 45, 2400000], ['لیزر', 30, 1800000]], [5, 4, 4, 5, 3, 4]],
  ['mahan', 'آرایشگاه مردانه ماهان', 'barber', 35.7219, 51.3347, 'تهران', 'خیابان آزادی', 11, 22, [['اصلاح سر', 30, 280000], ['اصلاح ریش', 20, 150000], ['رنگ ریش', 30, 300000]], [4, 5]],
  ['rose', 'سالن زیبایی رز', 'hair', 35.8003, 51.4352, 'تهران', 'تجریش', 9, 19, [['براشینگ', 45, 420000], ['کراتینه', 180, 3800000], ['هایلایت', 150, 2900000], ['کوتاهی', 45, 600000]], [5, 5, 5, 4, 5]],
  ['aram', 'اسپای آرام', 'spa', 35.7448, 51.3755, 'تهران', 'یوسف‌آباد', 12, 22, [['ماساژ ریلکسی', 60, 1100000], ['ماساژ سنگ داغ', 90, 1600000]], [4, 4, 5]],
  ['labkhand', 'دندان‌پزشکی لبخند', 'dental', 35.7106, 51.4269, 'تهران', 'خیابان پیروزی', 8, 16, [['جرم‌گیری', 30, 900000], ['بلیچینگ', 60, 3500000]], []],
  ['pooneh', 'مرکز پوست و زیبایی پونه', 'skin', 35.7613, 51.3290, 'تهران', 'سعادت‌آباد', 10, 20, [['فیشیال', 60, 850000], ['میکرونیدلینگ', 45, 1900000]], [3, 4, 4, 2]],
  ['sepid', 'سالن سپید', 'hair', 35.6892, 51.3890, 'تهران', 'خیابان انقلاب', 9, 18, [['کوتاهی مو', 45, 550000], ['رنگ مو', 120, 1900000]], [5]],
  ['naghsh', 'ناخن نقش', 'nails', 32.6546, 51.668, 'اصفهان', 'خیابان چهارباغ', 10, 20, [['مانیکور', 45, 380000]], []],
];
const NAMES = ['مریم احمدی', 'نگار رضایی', 'سارا کریمی', 'الهام موسوی', 'زهرا حسینی', 'فاطمه نوری', 'پریسا جعفری', 'مینا صادقی', 'نازنین شریفی', 'هانیه رستمی', 'شیما کاظمی', 'آیدا فرهادی'];
const TEXTS = {
  5: ['خیلی راضی بودم؛ دقیق سر وقت شروع شد و نتیجه دقیقاً همان چیزی بود که می‌خواستم.', 'محیط تمیز و آرام، برخورد عالی. حتماً دوباره می‌آیم.', 'بهترین تجربه‌ام تا حالا. ممنون از دقت و حوصله‌تان.', ''],
  4: ['کار تمیز و خوب بود، فقط حدود ده دقیقه منتظر ماندم.', 'نتیجه خوب بود؛ قیمت کمی بالاتر از انتظارم بود.', ''],
  3: ['معمولی بود. نتیجه بد نبود ولی توضیح کافی درباره مراقبت بعدش داده نشد.'],
  2: ['نوبت با تأخیر نیم‌ساعته شروع شد و هماهنگی ضعیف بود.'],
  1: ['اصلاً راضی نبودم.'],
};
const REPLIES = ['ممنون از لطفتان؛ خوشحالیم که راضی بودید. منتظر دیدار دوباره‌تان هستیم.', 'از بازخوردتان ممنونیم. بابت انتظار عذرخواهی می‌کنیم؛ زمان‌بندی را اصلاح کرده‌ایم.'];

export function buildDemo({ port = 3001, sms = null } = {}) {
  const db = openDb(':memory:');
  const bid = seedSalon(db);
  const ownerId = seedOwner(db, bid, '09120000000', 'demo-pass-2026');
  const adminId = createPlatformAdmin(db, { phone: '09350000000', name: 'ناظر دمو', password: 'demo-admin-pass-2026' });
  db.prepare('UPDATE businesses SET deposit_percent=30').run();
  db.prepare("UPDATE businesses SET city='تهران', address='خیابان ولیعصر، بالاتر از پارک ملت، پلاک ۱۲', phone='021-88881234', about=?, lat=35.7575, lng=51.4098, category='hair', listed=1 WHERE id=?")
    .run('سالن تخصصی کوتاهی، رنگ و مراقبت ناخن با بیش از ده سال تجربه. محصولات حرفه‌ای، فضای آرام و رزرو بدون انتظار.', bid);

  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const cust = NAMES.map((n, i) => Number(db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?)').run(bid, '+98912' + String(1000000 + i * 7311), n).lastInsertRowid));
  const svcs = db.prepare('SELECT id,price FROM services WHERE business_id=?').all(bid);
  const tz = 'Asia/Tehran', now = Date.now(), today = utcMsToLocal(now, tz).date;
  const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const ins = db.prepare('INSERT INTO bookings(business_id,staff_id,service_id,customer_id,start_ms,end_ms,status,channel,token,created_ms,pay_status,completed_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  const pay = db.prepare('INSERT INTO payments(booking_id,gateway,authority,amount_toman,ref_id,status,created_ms,paid_ms) VALUES(?,?,?,?,?,?,?,?)');
  const completed = [];
  for (let back = 75; back >= 0; back--) {
    const d = addDays(today, -back);
    const n = Math.floor(rnd() * 4) + (back < 40 ? 3 : 1);
    for (let k = 0; k < n; k++) {
      const s = svcs[Math.floor(rnd() * svcs.length)], c = cust[Math.floor(rnd() * cust.length)];
      const start = localToUtcMs(d, 9 * 60 + Math.floor(rnd() * 16) * 30, tz);
      if (back === 0 && start > now) continue;
      const online = rnd() < 0.6, r = rnd();
      const payStatus = !online ? 'none' : r < 0.82 ? 'paid' : r < 0.92 ? 'failed' : 'expired';
      const status = payStatus === 'failed' || payStatus === 'expired' ? 'cancelled' : rnd() < 0.08 ? 'no_show' : back === 0 ? 'confirmed' : 'completed';
      const created = start - Math.floor(rnd() * 3 * 86400000) - 3600000;
      const id = Number(ins.run(bid, 1 + (k % 2), s.id, c, start, start + 3600000, status, online ? 'web' : 'phone', randomBytes(8).toString('hex'), created, payStatus, status === 'completed' ? start + 2 * 3600000 : null).lastInsertRowid);
      if (status === 'completed' && back <= 13) completed.push(id);
      if (online) {
        const amt = Math.round(s.price * 0.3 / 1000) * 1000;
        const paidAt = back === 0 ? now - Math.floor(rnd() * 3 * 3600000) : created + 120000;
        pay.run(id, 'zarinpal', 'A' + id + randomBytes(4).toString('hex'), amt, payStatus === 'paid' ? String(5e9 + id) : null, payStatus, back === 0 && payStatus === 'paid' ? paidAt - 120000 : created, payStatus === 'paid' ? paidAt : null);
      }
    }
  }
  // Reviews for the main salon: real flow (submitReview) so the cache, filters and audit log behave as in production.
  const owner = { id: ownerId, businessId: bid, role: 'owner' };
  const byPhoneDay = new Map();
  const leilaRatings = [5, 5, 4, 5, 5, 3, 5, 4, 5, 5, 2, 5, 4, 5, 5, 4, 5, 5, 4, 5];
  let made = 0;
  for (const bkId of completed) {
    if (made >= leilaRatings.length) break;
    const b = db.prepare('SELECT bk.*, c.phone FROM bookings bk JOIN customers c ON c.id=bk.customer_id WHERE bk.id=?').get(bkId);
    const at = b.completed_ms + 3 * 3600000, key = b.phone + '|' + Math.floor(at / 86400000);
    if ((byPhoneDay.get(key) || 0) >= 3 || at > now) continue;
    byPhoneDay.set(key, (byPhoneDay.get(key) || 0) + 1);
    const rating = leilaRatings[made], texts = TEXTS[rating];
    try {
      const rv = submitReview(db, b.id, { token: b.token, rating, body: texts[made % texts.length] }, at);
      if (made % 3 === 0 || rating <= 3) ownerReply(db, owner, rv.id, { body: REPLIES[rating >= 4 ? 0 : 1] }, at + 3600000);
      made++;
    } catch { /* skip ineligible */ }
  }
  // One held review (contains a phone number) and one reported review, so the moderation queue has work.
  const extra = completed.filter(id => !db.prepare('SELECT 1 FROM reviews WHERE booking_id=?').get(id));
  if (extra[0]) { const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(extra[0]); submitReview(db, b.id, { token: b.token, rating: 5, body: 'عالی بود، برای نوبت به ۰۹۱۲۳۴۵۶۷۸۹ پیام بدهید' }, Math.min(now, b.completed_ms + 3600000)); }
  const firstPub = db.prepare("SELECT id FROM reviews WHERE business_id=? AND status='published' AND rating<=3 ORDER BY id LIMIT 1").get(bid);
  if (firstPub) reportReview(db, firstPub.id, { reason: 'fake', note: 'این مشتری را در سوابق خود نداریم' }, { kind: 'owner', key: `owner:${ownerId}`, actor: `owner:${ownerId}`, businessId: bid }, now - 3600000);

  // Marketplace demo: more businesses (fake), each with its own reviews.
  let custSeq = 0;
  for (const [slug, name, cat, lat, lng, city, address, from, to, list, ratings] of DEMO_BIZ) {
    const id = Number(db.prepare('INSERT INTO businesses(slug,name,lat,lng,category,listed,city,address) VALUES(?,?,?,?,?,1,?,?)').run(slug, name, lat, lng, cat, city, address).lastInsertRowid);
    const st = Number(db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(id, 'همکار').lastInsertRowid);
    const svcIds = [];
    for (const [n, d, p] of list) { const s = Number(db.prepare('INSERT INTO services(business_id,name,duration_min,price) VALUES(?,?,?,?)').run(id, n, d, p).lastInsertRowid); svcIds.push(s); db.prepare('INSERT INTO staff_services VALUES(?,?)').run(st, s); }
    for (const wd of [0, 1, 2, 3, 4, 6]) db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(st, wd, from * 60, to * 60);
    ratings.forEach((rating, i) => {
      const cname = NAMES[(custSeq + i) % NAMES.length], phone = '+98935' + String(2000000 + ++custSeq);
      const cid = Number(db.prepare('INSERT INTO customers(business_id,phone,name) VALUES(?,?,?)').run(id, phone, cname).lastInsertRowid);
      const end = now - (i + 1) * 86400000, token = randomBytes(8).toString('hex');
      const bk = Number(ins.run(id, st, svcIds[i % svcIds.length], cid, end - 3600000, end, 'completed', 'web', token, end - 2 * 86400000, 'none', end + 3600000).lastInsertRowid);
      const texts = TEXTS[rating];
      submitReview(db, bk, { token, rating, body: texts[i % texts.length] }, end + 5 * 3600000);
    });
  }
  void adminId;
  backfillBusinessCategories(db); // the demo businesses were inserted after migrate(): give them their primary category too
  const base = `http://localhost:${port}`;
  // One completed booking still open for review, so the customer-side form can be tried in the browser.
  const open = db.prepare("SELECT bk.id, bk.token FROM bookings bk WHERE bk.business_id=? AND bk.status='completed' AND bk.completed_ms>? AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.booking_id=bk.id) ORDER BY bk.completed_ms DESC LIMIT 1").get(bid, now - 13 * 86400000);
  const reviewLink = open ? `${base}/m/${open.id}?t=${open.token}#review` : null;
  // The demo DB lives in memory, so its photos go to a throw-away temp folder.
  const mediaDir = mkdtempSync(join(tmpdir(), 'nobatyar-demo-media-'));
  return { db, reviewLink, mediaDir, app: createApp({ db, gateway: makeMockGateway({ baseUrl: base }), baseUrl: base, map: mapConfigFromEnv(), bookingOtp: true, mediaDir, adapters: { ...defaultAdapters(), ...(sms ? { sms } : {}) } }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.DEMO_PORT || 3001);
  // Demo numbers are fake: real SMS here only makes sense with SMS_ALLOWLIST set (see .env).
  const { app, reviewLink } = buildDemo({ port, sms: process.env.SMS_LIVE === '1' && process.env.SMS_ALLOWLIST ? smsFromEnv() : null });
  app.server.listen(port, () => {
    console.log(`Demo on http://localhost:${port}  (in-memory; owner 09120000000 / demo-pass-2026, moderator 09350000000 / demo-admin-pass-2026)`);
    if (reviewLink) console.log(`Customer review form: ${reviewLink}`);
  });
}
