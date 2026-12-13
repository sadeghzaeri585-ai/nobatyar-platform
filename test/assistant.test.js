import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createBooking } from '../src/booking.js';
import { defaultAdapters } from '../src/channels/index.js';
import { makeMockGateway } from '../src/payments/zarinpal.js';
import { understand, parseTime } from '../src/assistant/nlu.js';

// Wednesday 2026-12-02, 08:30 in Tehran. Seeded salon works Sat–Thu 09:00–18:00.
const NOW = Date.parse('2026-12-02T05:00:00Z');
const TODAY = '2026-12-02';
const PHONE = '09121112233', OTHER = '09124445566';

test('NLU: intents, Persian dates, times and phone numbers', () => {
  const u = understand('فردا بعد از ساعت ۵ کوتاهی مو می‌خوام', TODAY);
  assert.equal(u.date, '2026-12-03'); assert.deepEqual(u.time, { from: 17 * 60 });
  assert.equal(understand('نوبت‌های من', TODAY).intent, 'mine');
  assert.equal(understand('نوبتم رو کنسل کن', TODAY).intent, 'cancel');
  assert.equal(understand('جابه‌جاش کن', TODAY).intent, 'reschedule');
  assert.equal(understand('ساعت کاری سالن لیلا', TODAY).intent, 'hours');
  assert.equal(understand('آدرس کجاست', TODAY).intent, 'address');
  assert.equal(understand('وضعیت پرداخت بیعانه', TODAY).intent, 'pay_status');
  assert.equal(understand('سلام، نوبت می‌خوام', TODAY).intent, 'book', 'a greeting does not hide the request');
  const sat = understand('شنبه صبح مانیکور', TODAY);
  assert.equal(sat.date, '2026-12-05'); assert.deepEqual(sat.time, { from: 480, to: 720 });
  assert.equal(understand('سه‌شنبه', TODAY).date, '2026-12-08', '"سه" in سه‌شنبه is not the number three');
  assert.equal(understand('پس‌فردا', TODAY).date, '2026-12-04');
  assert.equal(understand('۱۲ دی', TODAY).date, '2027-01-02', 'Jalali day + month');
  assert.deepEqual(parseTime('ساعت پنج عصر'), { at: 17 * 60 });
  assert.deepEqual(understand('ساعت ۱۰ و نیم صبح', TODAY).time, { at: 10 * 60 + 30 });
  assert.deepEqual(understand('قبل از ۱۲ ظهر', TODAY).time, { to: 12 * 60 });
  assert.equal(understand('زودترین وقت رنگ مو نزدیک من', TODAY).earliest, true);
  assert.equal(understand('زودترین وقت رنگ مو نزدیک من', TODAY).nearby, true);
  assert.equal(understand('شماره‌ام ۰۹۱۲ ۱۱۱ ۲۲۳۳', TODAY).phone, '+989121112233');
  assert.equal(understand('دومی', TODAY).ordinal, 1);
  assert.equal(understand('بله', TODAY).yes, true);
  assert.equal(understand('نه', TODAY).no, true);
});

function capture() {
  const sent = [];
  return { name: 'sms', sent, last: () => /(\d{5})/.exec(sent.at(-1)?.body || '')?.[1], async send({ to, body }) { sent.push({ to, body }); return { ok: true }; } };
}
async function serve({ app = {}, deposit = 0 } = {}) {
  const db = openDb(); seedSalon(db);
  db.prepare("UPDATE businesses SET listed=1, lat=35.7575, lng=51.4098, city='تهران', address='خیابان نمونه', phone='021-0000', deposit_percent=?").run(deposit);
  const sms = capture();
  let now = NOW;
  const a = createApp({ db, now: () => now, adapters: { ...defaultAdapters(), sms }, ...app });
  await new Promise(r => a.server.listen(0, r));
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const j = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  let conv = null;
  const say = async (msg, extra = {}) => {
    const [st, d] = await j('/api/assistant/message', { conversationId: conv, ...(typeof msg === 'string' ? { text: msg } : { action: msg }), ...extra });
    assert.equal(st, 200, JSON.stringify(d)); conv = d.conversationId; return d.reply;
  };
  const verify = async (phone, extra = {}) => {
    await j('/api/otp/request', { phone, purpose: 'booking' });
    const [, v] = await j('/api/otp/verify', { phone, purpose: 'booking', code: sms.last() });
    return say({ type: 'verified', phone, proof: v.proof, ...extra });
  };
  return { db, j, say, verify, sms, newConversation: () => { conv = null; }, get conv() { return conv; }, setNow: v => { now = v; }, close: () => a.server.close() };
}
const cardOf = (reply, kind) => reply.find(r => r.kind === kind);
const texts = reply => reply.filter(r => r.kind === 'text').map(r => r.text).join('\n');
const bookings = db => db.prepare('SELECT * FROM bookings').all();

test('assistant: books through OTP and a button-only, single-use confirmation', async () => {
  const s = await serve();
  try {
    let r = await s.say('فردا بعد از ساعت ۵ کوتاهی مو');
    const slots = cardOf(r, 'slots');
    assert.ok(slots, texts(r));
    assert.match(slots.groups[0].day, /^فردا/);
    assert.equal(slots.groups[0].items[0].label, '۱۷:۰۰', 'only times after 17:00 on the asked day');

    r = await s.say({ type: 'pick', list: slots.list, i: 0 });
    const ver = cardOf(r, 'verify');
    assert.ok(ver, 'identity is required before booking'); assert.equal(ver.needName, true);

    r = await s.verify(PHONE, { name: 'مریم احمدی' });
    const confirm = cardOf(r, 'confirm');
    assert.ok(confirm); assert.match(confirm.id, /^[a-f0-9]{48}$/);
    assert.ok(confirm.rows.some(([k, v]) => k === 'خدمت' && v === 'کوتاهی مو'));
    assert.equal(bookings(s.db).length, 0, 'nothing is booked before the confirmation');

    r = await s.say('بله');
    assert.match(texts(r), /دکمه/, 'a typed yes never commits');
    assert.equal(bookings(s.db).length, 0);

    r = await s.say({ type: 'confirm', id: confirm.id });
    const done = cardOf(r, 'result');
    assert.equal(done.ok, true); assert.equal(done.title, 'نوبت ثبت شد'); assert.match(done.link.href, /^\/m\/\d+\?t=[a-f0-9]{32}$/);
    const [b] = bookings(s.db);
    assert.equal(b.channel, 'assistant'); assert.equal(new Date(b.start_ms).toISOString(), '2026-12-03T13:30:00.000Z');

    r = await s.say({ type: 'confirm', id: confirm.id });
    assert.equal(cardOf(r, 'result').ok, true, 'repeating the confirm returns the stored result');
    assert.equal(bookings(s.db).length, 1, 'and does not book twice');

    // The activity log has the tool trail, but no message text and no full phone number.
    const events = s.db.prepare('SELECT action, status, detail FROM assistant_events').all();
    for (const a of ['understand', 'search', 'availability', 'verify', 'prepare_book', 'commit_book']) assert.ok(events.some(e => e.action === a), a);
    const dump = JSON.stringify(events);
    assert.ok(!dump.includes('1112233') && !dump.includes('کوتاهی'), 'log holds no phone or message text');
  } finally { s.close(); }
});

test('assistant: confirmations are bound to the conversation and expire after 5 minutes', async () => {
  const s = await serve();
  try {
    let r = await s.say('فردا صبح مانیکور');
    r = await s.say({ type: 'pick', list: cardOf(r, 'slots').list, i: 0 });
    r = await s.verify(PHONE, { name: 'مریم احمدی' });
    const { id } = cardOf(r, 'confirm');
    const mine = s.conv;
    s.newConversation();
    r = await s.say({ type: 'confirm', id });
    assert.match(texts(r), /معتبر نیست/, 'another conversation cannot use it');
    assert.equal(bookings(s.db).length, 0);

    s.setNow(NOW + 5 * 60_000 + 1);
    const [, d] = await s.j('/api/assistant/message', { conversationId: mine, action: { type: 'confirm', id } });
    assert.match(d.reply.map(x => x.text || '').join(' '), /مهلت تأیید/);
    assert.equal(bookings(s.db).length, 0, 'an expired confirmation books nothing');
    assert.ok(d.reply.some(x => x.kind === 'confirm' && x.id !== id), 'a fresh confirmation is offered');
  } finally { s.close(); }
});

test('assistant: private data needs OTP; a phone only sees and changes its own bookings', async () => {
  const s = await serve();
  try {
    const slot = '2026-12-05T06:30:00.000Z'; // Saturday 10:00 Tehran
    const { booking } = createBooking(s.db, 'leila', { serviceId: 1, start: slot, name: 'مریم احمدی', phone: PHONE }, NOW);

    let r = await s.say('نوبت‌های من');
    assert.ok(cardOf(r, 'verify'), 'no list without verification');
    assert.ok(!JSON.stringify(r).includes('کوتاهی'));

    r = await s.say('شماره‌ام ۰۹۱۲۱۱۱۲۲۳۳ است، نوبت‌هام رو بگو');
    assert.ok(cardOf(r, 'verify'), 'a typed number is not proof');

    r = await s.verify(OTHER);
    r = await s.say('نوبت‌های من');
    assert.match(texts(r), /پیدا نکردم/, 'another phone sees nothing');
    r = await s.say('نوبتم رو لغو کن');
    assert.ok(!cardOf(r, 'confirm'));

    s.newConversation();
    r = await s.say('نوبتم رو لغو کن');
    r = await s.verify(PHONE);
    const c = cardOf(r, 'confirm');
    assert.ok(c?.danger, 'cancel asks for an explicit confirmation');
    assert.equal(s.db.prepare('SELECT status FROM bookings WHERE id=?').get(booking.id).status, 'confirmed');
    r = await s.say({ type: 'confirm', id: c.id });
    assert.equal(cardOf(r, 'result').title, 'نوبت لغو شد');
    assert.equal(s.db.prepare('SELECT status FROM bookings WHERE id=?').get(booking.id).status, 'cancelled');
  } finally { s.close(); }
});

test('assistant: reschedules after asking for the new time', async () => {
  const s = await serve();
  try {
    const { booking } = createBooking(s.db, 'leila', { serviceId: 1, start: '2026-12-05T06:30:00.000Z', name: 'مریم احمدی', phone: PHONE }, NOW);
    let r = await s.say('نوبتم رو جابه‌جا کن');
    r = await s.verify(PHONE);
    assert.match(texts(r), /چه روز و ساعتی/);
    r = await s.say('فردا عصر');
    const slots = cardOf(r, 'slots');
    assert.match(slots.groups[0].day, /^فردا/);
    r = await s.say('اولی');
    const c = cardOf(r, 'confirm');
    assert.ok(c.rows.some(([k]) => k === 'از') && c.rows.some(([k]) => k === 'به'));
    r = await s.say({ type: 'confirm', id: c.id });
    assert.equal(cardOf(r, 'result').title, 'نوبت جابه‌جا شد');
    const moved = s.db.prepare('SELECT start_ms FROM bookings WHERE id=?').get(booking.id).start_ms;
    assert.equal(new Date(moved).toISOString(), '2026-12-03T11:30:00.000Z', 'Thursday 15:00 Tehran, the first afternoon time');
    r = await s.say('پس‌فردا');
    assert.match(texts(r), /چه کاری|متوجه/, 'the finished task is not reused');
  } finally { s.close(); }
});

test('assistant: deposit goes through the gateway and is not reported as booked', async () => {
  const s = await serve({ deposit: 30, app: { gateway: makeMockGateway({ baseUrl: 'http://x.test' }) } });
  try {
    let r = await s.say('نوبت رنگ مو در سالن لیلا برای شنبه');
    r = await s.say({ type: 'pick', list: cardOf(r, 'slots').list, i: 0 });
    r = await s.verify(PHONE, { name: 'مریم احمدی' });
    const c = cardOf(r, 'confirm');
    assert.ok(c.rows.some(([k, v]) => k === 'بیعانه‌ی آنلاین' && /۶۱۲٬۰۰۰/.test(v)));
    r = await s.say({ type: 'confirm', id: c.id });
    const pay = cardOf(r, 'pay');
    assert.ok(pay?.href.startsWith('http://x.test/pay/mock'));
    assert.ok(!cardOf(r, 'result'), 'no "booked" claim before payment');
    assert.equal(bookings(s.db)[0].pay_status, 'pending');
  } finally { s.close(); }
});

test('assistant: answers hours, prices and policy for a named salon', async () => {
  const s = await serve();
  try {
    let r = await s.say('ساعت کاری سالن لیلا');
    assert.match(texts(r), /جمعه: تعطیل/); assert.match(texts(r), /شنبه: ۹:۰۰ تا ۱۸:۰۰/);
    r = await s.say('قیمت‌ها چنده؟');
    assert.match(texts(r), /کوتاهی مو: ۶۵۰٬۰۰۰ تومان/, 'follow-up uses the salon in focus');
    r = await s.say('شرایط لغو چیه');
    assert.match(texts(r), /۲ ساعت/);
    r = await s.say('آدرس');
    assert.match(texts(r), /تهران، خیابان نمونه/);
  } finally { s.close(); }
});

test('assistant: search uses the key word of a service; a salon in focus keeps the request', async () => {
  const s = await serve();
  try {
    const b = Number(s.db.prepare("INSERT INTO businesses(slug,name,listed,lat,lng) VALUES('nil','ناخن نیل',1,35.76,51.41)").run().lastInsertRowid);
    s.db.prepare("INSERT INTO services(business_id,name,duration_min,price) VALUES(?,'کوتاهی',30,300000),(?,'مانیکور ژل',60,450000)").run(b, b);
    let r = await s.say('کوتاهی مو');
    assert.deepEqual(cardOf(r, 'options').items.map(i => i.title).sort(), ['سالن لیلا', 'ناخن نیل'], '"کوتاهی مو" also finds a service named "کوتاهی"');
    s.newConversation();
    await s.say('قیمت‌های سالن لیلا');
    r = await s.say('نوبت مانیکور فردا');
    assert.ok(cardOf(r, 'slots'), 'no salon list: the salon just asked about offers it');
    assert.match(texts(r), /سالن لیلا/);
  } finally { s.close(); }
});

test('assistant: rate limit, message size and unknown actions', async () => {
  const s = await serve({ app: { limits: { assistant: 2 } } });
  try {
    assert.equal((await s.j('/api/assistant/message', { text: 'x'.repeat(301) }))[0], 400);
    assert.equal((await s.j('/api/assistant/message', { action: { type: 'drop_tables' } }))[0], 400);
    assert.equal((await s.j('/api/assistant/message', { text: 'سلام' }))[0], 429);
  } finally { s.close(); }
});
