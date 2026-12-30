// Customer assistant (V1): multi-turn Persian conversation over controlled tools.
//
// Layers (Blueprint voice-assistant proposal):
//   1. interface      – public/assistant.js (text now; voice later feeds the same text in)
//   2. orchestration  – this file: conversation state, which question to ask next, which card to show
//   3. business tools – tools.js, wrapping discover / availability / the booking engine
//   4. security       – OTP-verified phone before any private data, button-only confirmations (single use,
//                       5 minutes, idempotent), ownership checks again at commit, activity log without message text.
// The understanding step (nlu.js) is rule-based and can later be swapped for an approved model behind the same
// `understand(text, today)` contract; the model would still only choose among these tools, never touch the DB.
import { randomBytes } from 'node:crypto';
import { AppError } from '../errors.js';
import { getBusiness, getService } from '../availability.js';
import { cancelBooking, getBooking, rescheduleBooking } from '../booking.js';
import { checkPhoneProof } from '../otp.js';
import { applyConsentCommand, parseConsentCommand } from '../consents.js';
import { normalizePhone } from '../phone.js';
import { depositAmount } from '../payments/service.js';
import { latinDigits } from '../text.js';
import { utcMsToLocal } from '../time.js';
import { understand } from './nlu.js';
import { makeConversationStore } from './state.js';
import * as T from './tools.js';

const PLATFORM_TZ = 'Asia/Tehran';
export const MAX_TEXT = 300;
const PROOF_USE_MS = 14 * 60_000; // phone proofs live 15 minutes; stop relying on one a little earlier
const CHANGE_INTENTS = ['cancel', 'reschedule', 'mine', 'pay_status', 'pay'];
const INFO_INTENTS = ['hours', 'address', 'price', 'policy'];

const ERR_FA = {
  slot_taken: 'این وقت همین حالا پر شد.',
  too_soon: 'این وقت خیلی نزدیک است و دیگر قابل رزرو نیست.',
  too_far: 'این تاریخ از بازه‌ی رزرو سالن بیرون است.',
  too_late_to_cancel: 'زمان لغو آنلاین این نوبت گذشته است؛ لطفاً با سالن تماس بگیرید.',
  too_late_to_change: 'زمان تغییر آنلاین این نوبت گذشته است؛ لطفاً با سالن تماس بگیرید.',
  not_active: 'این نوبت دیگر فعال نیست.',
  phone_unverified: 'تأیید شماره منقضی شده است؛ لطفاً دوباره تأیید کنید.',
  not_yours: 'این نوبت متعلق به شماره‌ی تأییدشده نیست.',
  payments_unavailable: 'پرداخت آنلاین این سالن فعلاً در دسترس نیست؛ نوبت ثبت نشد.',
  gateway_error: 'اتصال به درگاه پرداخت برقرار نشد و نوبت قطعی نشد. چند دقیقه بعد دوباره امتحان کنید.',
  business_not_found: 'این سالن پیدا نشد.', service_not_found: 'این خدمت پیدا نشد.', booking_not_found: 'این نوبت پیدا نشد.',
  staff_not_found: 'این متخصص این خدمت را انجام نمی‌دهد.',
  bad_name: 'نام باید بین ۲ تا ۸۰ حرف باشد.', bad_phone: 'شماره‌ی موبایل درست نیست.',
  dismissed: 'این درخواست قبلاً کنار گذاشته شده بود.',
};
const errFa = code => ERR_FA[code] || 'انجام نشد. لطفاً دوباره امتحان کنید.';

/**
 * makeAssistant({ db, now, paymentsOn, placeBooking, afterCancel }) → { handle(body) }.
 * placeBooking(business, body, {requireProof}) is the server's single public booking path (deposit, SMS, gateway).
 */
export function makeAssistant({ db, now = () => Date.now(), paymentsOn = false, placeBooking, afterCancel = async () => {}, ai = null,
  ttlMs = 30 * 60_000, maxConversations = 5000 }) {
  // Conversation state lives in SQLite (survives a restart); phone, proof, name and location only in memory (state.js).
  const store = makeConversationStore(db, { now, ttlMs, maxPrivate: maxConversations });

  /** One request at a time per conversation; the state is loaded first and always written back, even after an error. */
  function handle(body = {}) {
    return store.serialize(body.conversationId, async () => {
      const c = store.load(body.conversationId);
      try { return await handleIn(c, body); } finally { store.save(c); }
    });
  }

  async function handleIn(c, body) {
    const out = [];
    const x = {
      c, out,
      say: text => out.push({ kind: 'text', text }),
      card: obj => out.push(obj),
      log: (action, status, extra) => T.logEvent(db, c.id, action, status, now(), extra),
    };
    if (body.location) setLocation(c, body.location);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length > MAX_TEXT) throw new AppError(400, 'text_too_long', `Message must be at most ${MAX_TEXT} characters`);
    if (body.action != null && (typeof body.action !== 'object' || typeof body.action.type !== 'string')) throw new AppError(400, 'bad_action', 'Unknown action');
    try {
      if (body.action) await onAction(x, body.action);
      else if (text) await onText(x, text);
      else welcome(x);
    } catch (e) {
      if (!(e instanceof AppError) || e.code === 'bad_action') throw e;
      x.log('error', e.code);
      x.say(errFa(e.code));
    }
    return { conversationId: c.id, reply: out };
  }

  // ---------- helpers ----------
  const verified = c => !!c.phone && c.proofUntil > now();
  const bizRow = id => db.prepare('SELECT * FROM businesses WHERE id=?').get(id);
  function setLocation(c, loc) {
    const lat = Number(loc?.lat), lng = Number(loc?.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180)
      c.location = { lat: Math.round(lat * 1000) / 1000, lng: Math.round(lng * 1000) / 1000 };
  }
  // Random, not a counter: a counter starts over with the state, and a button on an old card would then match a new list.
  function setList(c, kind, items) { c.list = { id: 'L' + randomBytes(6).toString('hex'), kind, items }; return c.list.id; }
  const newTask = kind => ({ kind, slug: null, serviceId: null, hint: null, text: '', date: null, time: null, earliest: false, nearby: false, start: null, bookingId: null });
  function suggestions() {
    const top = T.marketServices(db).slice(0, 2).map(s => `زودترین نوبت ${s.name}`);
    return [...top, 'نوبت‌های من', 'سالن‌های نزدیک من'];
  }
  const chips = (x, items = suggestions()) => x.card({ kind: 'chips', items });
  function dropTask(x) {
    T.dropConfirmations(db, x.c.id, now());
    x.c.task = null; x.c.list = null; x.c.awaitingConfirm = false;
  }
  function welcome(x) {
    x.say('سلام! من دستیار نوبت‌یار هستم. می‌توانم برایتان نوبت بگیرم، نوبت‌هایتان را نشان بدهم، جابه‌جا یا لغو کنم و درباره‌ی ساعت کاری، آدرس و قیمت‌ها جواب بدهم.');
    chips(x);
  }
  /** Shows the OTP card when the phone is not (or no longer) verified. Returns true if the flow must wait. */
  function needVerified(x, why) {
    if (verified(x.c)) return false;
    x.say(`برای ${why}، اول شماره‌ی موبایلتان را با کد پیامکی تأیید کنید.`);
    x.card({ kind: 'verify', reason: why, phone: x.c.phone ? latinDigits(x.c.phone).replace(/^\+98/, '0') : '', needName: x.c.task?.kind === 'book' && !x.c.name });
    return true;
  }

  // ---------- text ----------
  async function onText(x, text) {
    const { c } = x;
    // A whole message that is exactly STOP / «لغو۱۱» / «توقف» (or START / «شروع پیامک») changes message consent (N10).
    const consentCmd = parseConsentCommand(text);
    if (consentCmd) { dropTask(x); c.task = { ...newTask('consent'), op: consentCmd }; x.log('understand', 'consent_' + consentCmd); return resume(x); }
    const today = utcMsToLocal(now(), PLATFORM_TZ).date;
    const u = understand(text, today);
    // Optional AI fallback: only when the rules found nothing at all. It can fill intent/date/time/earliest/nearby,
    // never yes/no/phone/choice, so it cannot confirm or pick anything for the customer.
    let viaAi = false;
    if (ai?.enabled && !u.intent && !u.yes && !u.no && u.ordinal == null && !u.phone && !c.awaitingConfirm) {
      let businessId = null;
      if (c.slug) { try { businessId = getBusiness(db, c.slug).id; } catch { /* unlisted or removed */ } }
      const extra = await ai.understand(text, { today, businessId });
      if (extra?.intent) { viaAi = true; for (const k of ['intent', 'date', 'time', 'earliest', 'nearby']) if (extra[k] !== undefined) u[k] = extra[k]; }
    }
    x.log('understand', u.intent || (u.ordinal != null ? 'pick' : u.yes ? 'yes' : u.no ? 'no' : 'none'), viaAi ? { detail: { via: 'ai' } } : undefined);

    // A typed or spoken "yes" never commits anything: the confirm button is the only way.
    if (u.yes && c.awaitingConfirm) return x.say('برای انجام نهایی، دکمه‌ی «تأیید» روی کارت را بزنید. اگر منصرف شدید، «انصراف» را بزنید.');
    if (u.no && !u.intent && (c.task || c.awaitingConfirm)) { dropTask(x); x.say('باشه، انجامش ندادم. کار دیگری هست؟'); return chips(x); }
    if (u.phone && !verified(c)) {
      c.phone = u.phone; c.proofUntil = 0;
      x.say('برای امنیت، شماره فقط با کد پیامکی تأیید می‌شود.');
      return x.card({ kind: 'verify', reason: 'تأیید شماره', phone: u.phone.replace(/^\+98/, '0'), needName: c.task?.kind === 'book' && !c.name });
    }
    if (u.ordinal != null && c.list && !u.intent) return pick(x, { list: c.list.id, i: u.ordinal });

    const intent = u.intent;
    const biz = T.matchBusiness(db, text);
    if (CHANGE_INTENTS.includes(intent)) {
      const kind = intent === 'pay' ? 'pay_status' : intent;
      if (c.task?.kind !== kind || kind !== 'reschedule') { dropTask(x); c.task = newTask(kind); }
      const t = c.task;
      t.payInfo = intent === 'pay';
      if (biz) t.slug = biz.slug;
      mergeWhen(t, u);
      return resume(x);
    }
    if (INFO_INTENTS.includes(intent)) return info(x, intent, text);
    if (!intent && c.infoKind && biz) return info(x, c.infoKind, text);
    if (c.task?.kind === 'reschedule' && c.task.bookingId && (u.date || u.time || u.earliest) && (!intent || intent === 'book')) {
      mergeWhen(c.task, u); return resume(x);
    }
    const svc = T.matchService(T.marketServices(db), text);
    if (intent === 'book' || svc || biz || u.nearby || (c.task?.kind === 'book' && (u.date || u.time || u.earliest))) {
      if (c.task?.kind !== 'book') { dropTask(x); c.task = newTask('book'); }
      const t = c.task;
      T.dropConfirmations(db, c.id, now()); c.awaitingConfirm = false;
      if (biz && biz.slug !== t.slug) { t.slug = biz.slug; t.serviceId = null; t.start = null; }
      if (svc && svc.name !== t.hint) { t.hint = svc.name; t.serviceId = null; t.start = null; }
      if (u.nearby && !biz) { t.nearby = true; t.slug = null; t.serviceId = null; t.start = null; }
      // Right after a question about a salon, "یه نوبت می‌خوام" / "نوبت مانیکور" means that salon, if it offers the service.
      if (!t.slug && !t.nearby && c.slug) {
        const focus = getBusiness(db, c.slug);
        if (!svc || T.matchService(T.activeServices(db, focus.id), text)) { t.slug = c.slug; t.serviceId = null; }
      }
      t.text = `${t.text} ${u.text}`.slice(-400);
      mergeWhen(t, u);
      return resume(x);
    }
    if (intent === 'greet') return welcome(x);
    if (intent === 'help') {
      x.say('مثلاً بنویسید: «فردا بعد از ساعت ۵ کوتاهی مو»، «زودترین نوبت مانیکور نزدیک من»، «نوبت‌های من»، «نوبتم را لغو کن» یا «ساعت کاری سالن لیلا».');
      return chips(x);
    }
    x.say('متوجه نشدم. مثلاً بگویید «فردا عصر نوبت کوتاهی مو» یا «نوبت‌های من».');
    chips(x);
  }
  function mergeWhen(t, u) {
    if (u.date) t.date = u.date;
    if (u.time) t.time = u.time;
    if (u.earliest) { t.earliest = true; t.date = u.date || null; }
    if (u.date || u.time || u.earliest) t.start = null;
  }

  // ---------- actions (buttons) ----------
  async function onAction(x, a) {
    const { c } = x;
    switch (a.type) {
      case 'pick': return pick(x, a);
      case 'confirm': return commit(x, a.id);
      case 'dismiss': dropTask(x); x.say('باشه، انجامش ندادم. کار دیگری هست؟'); return chips(x);
      case 'location': setLocation(c, a); if (!c.location) return x.say('موقعیت دریافت نشد.'); return resume(x);
      case 'name': {
        const name = String(a.name || '').trim();
        if (name.length < 2 || name.length > 80) return x.say(errFa('bad_name'));
        c.name = name; return resume(x);
      }
      case 'verified': {
        checkPhoneProof(db, a.proof, a.phone, now()); // throws phone_unverified for a wrong or expired proof
        const phone = normalizePhone(latinDigits(String(a.phone)));
        if (phone !== c.phone) c.name = null;
        c.phone = phone; c.proof = a.proof; c.proofUntil = now() + PROOF_USE_MS;
        const name = String(a.name || '').trim();
        if (name.length >= 2 && name.length <= 80) c.name = name;
        x.log('verify', 'ok', { detail: { phone: T.maskPhone(phone) } });
        if (!c.task) { x.say('شماره‌ی شما تأیید شد. چه کاری برایتان انجام بدهم؟'); return chips(x, ['نوبت‌های من', ...suggestions().slice(0, 2)]); }
        return resume(x);
      }
      case 'reset': dropTask(x); Object.assign(c, { slug: null, infoKind: null, phone: null, proof: null, proofUntil: 0, name: null, location: null }); return welcome(x);
      default: throw new AppError(400, 'bad_action', 'Unknown action');
    }
  }
  function pick(x, a) {
    const { c } = x, L = c.list;
    if (!L || a.list !== L.id) return x.say('این فهرست قدیمی شده است؛ لطفاً از آخرین پیام انتخاب کنید.');
    const item = L.items[Number(a.i)];
    if (!item) return x.say('گزینه‌ای با این شماره نیست.');
    if (L.kind === 'booking') {
      const op = ['cancel', 'reschedule'].includes(a.op) ? a.op : ['cancel', 'reschedule'].includes(c.task?.kind) ? c.task.kind : null;
      if (!op) return x.say('از دکمه‌های «جابه‌جایی» یا «لغو» زیر همان نوبت استفاده کنید.');
      dropTask(x); c.task = newTask(op); c.task.bookingId = item.id;
      return resume(x);
    }
    const t = c.task;
    if (!t) return x.say('این فهرست قدیمی شده است؛ دوباره بگویید چه می‌خواهید.');
    if (L.kind === 'business') { t.slug = item.slug; t.serviceId = null; t.start = null; }
    if (L.kind === 'service') { t.serviceId = item.id; t.start = null; }
    if (L.kind === 'slot') t.start = item.start;
    return resume(x);
  }

  function resume(x) {
    const t = x.c.task;
    if (!t) { x.say('چه کاری برایتان انجام بدهم؟'); return chips(x); }
    if (t.kind === 'book') return continueBook(x);
    if (t.kind === 'mine') return showMine(x);
    if (t.kind === 'pay_status') return showPay(x);
    if (t.kind === 'consent') return applyConsent(x);
    return continueChange(x);
  }

  // ---------- message consent (N10) ----------
  function applyConsent(x) {
    const { c } = x, op = c.task.op;
    if (needVerified(x, op === 'stop' ? 'قطع پیام‌ها' : 'فعال کردن دوبارهٔ یادآوری‌ها')) return;
    const r = applyConsentCommand(db, { phone: c.phone, command: op, source: 'customer:assistant', now: now() });
    x.log('consent', op, { detail: { businesses: r.customers, changed: r.changed } });
    c.task = null;
    if (!r.customers) return x.say('با این شماره نوبتی در نوبت‌یار ثبت نشده است و پیامی هم برایتان فرستاده نمی‌شود.');
    if (op === 'stop') return x.say('باشه. سالن‌هایی که در نوبت‌یار از آن‌ها نوبت گرفته‌اید دیگر یادآوری، درخواست نظر یا پیام تبلیغاتی برایتان نمی‌فرستند. پیامک تأیید و لغو نوبت‌هایی که خودتان ثبت کنید همچنان ارسال می‌شود. برای برگرداندن یادآوری‌ها «شروع پیامک» بنویسید.');
    x.say('یادآوری نوبت‌ها و درخواست نظر دوباره فعال شد. پیام تبلیغاتی فقط وقتی فرستاده می‌شود که خودتان در صفحهٔ نوبت اجازه بدهید.');
  }

  // ---------- booking ----------
  function continueBook(x) {
    const { c } = x, t = c.task;
    if (!t.slug) {
      if (!t.hint && !t.nearby) { x.say('چه خدمتی می‌خواهید؟'); return chips(x, T.marketServices(db).slice(0, 6).map(s => `نوبت ${s.name}`)); }
      if (t.nearby && !c.location) {
        x.say('برای پیدا کردن سالن‌های نزدیک، اجازه‌ی دسترسی به موقعیت را بدهید. موقعیت فقط برای همین جست‌وجو و با دقت حدود ۱۰۰ متر استفاده می‌شود.');
        return x.card({ kind: 'location' });
      }
      const results = T.searchBusinesses(db, { q: t.hint ? T.searchTerm(t.hint) : '', location: t.nearby ? c.location : null }, now());
      x.log('search', 'ok', { detail: { count: results.length, nearby: !!t.nearby } });
      if (!results.length) { x.say(t.hint ? `فعلاً سالنی برای «${t.hint}» در نوبت‌یار پیدا نکردم.` : 'سالنی در این نزدیکی پیدا نکردم.'); return chips(x); }
      if (results.length === 1) t.slug = results[0].slug;
      else {
        const list = setList(c, 'business', results.map(r => ({ slug: r.slug })));
        x.say(t.hint ? `این سالن‌ها «${t.hint}» دارند. کدام را انتخاب می‌کنید؟` : 'این سالن‌ها نزدیک شما هستند. کدام را انتخاب می‌کنید؟');
        return x.card({ kind: 'options', list, items: results.map((r, i) => ({ i, title: r.name,
          sub: [r.city, r.distanceKm != null ? `${T.faNum(r.distanceKm)} کیلومتر` : '', r.rating?.average ? `★ ${T.faNum(r.rating.average)}` : '', r.openNow?.open ? 'الان باز است' : '', r.minPrice ? `از ${T.toman(r.minPrice)}` : ''].filter(Boolean).join(' · ') })) });
      }
    }
    const business = getBusiness(db, t.slug);
    c.slug = t.slug;
    if (!t.serviceId) {
      const services = T.activeServices(db, business.id);
      const s = T.matchService(services, `${t.hint || ''} ${t.text}`) || (services.length === 1 ? services[0] : null);
      if (!s) {
        const list = setList(c, 'service', services.map(r => ({ id: r.id })));
        x.say(`در ${business.name} کدام خدمت را می‌خواهید؟`);
        return x.card({ kind: 'options', list, items: services.map((r, i) => ({ i, title: r.name, sub: `${r.price ? T.toman(r.price) : 'قیمت در سالن'} · ${T.faNum(r.duration_min)} دقیقه` })) });
      }
      t.serviceId = s.id;
    }
    const service = getService(db, business.id, t.serviceId);
    if (!t.start) return offerSlots(x, business, service, `وقت‌های خالی ${service.name} در ${business.name}`);
    if (needVerified(x, 'ثبت نوبت')) return;
    if (!c.name) c.name = T.lastNameOf(db, c.phone);
    if (!c.name) { x.say('نوبت به چه نامی ثبت شود؟'); return x.card({ kind: 'name' }); }

    const deposit = paymentsOn ? depositAmount(business, service) : 0;
    const id = T.createConfirmation(db, { conversationId: c.id, action: 'book', args: { slug: business.slug, serviceId: service.id, start: t.start, name: c.name }, phone: c.phone, businessId: business.id }, now());
    c.awaitingConfirm = true;
    x.log('prepare_book', 'ok', { businessId: business.id });
    x.say('جزئیات را بررسی کنید؛ اگر درست است «تأیید» را بزنید.');
    x.card({ kind: 'confirm', id, title: 'تأیید نوبت', expiresInSec: T.CONFIRM_TTL_MS / 1000,
      rows: [['سالن', business.name], ['خدمت', service.name], ['زمان', T.whenLabel(Date.parse(t.start), business.timezone, now())],
        ['مدت', `${T.faNum(service.duration_min)} دقیقه`], ['قیمت', service.price ? T.toman(service.price) : 'در سالن'],
        ...(deposit ? [['بیعانه‌ی آنلاین', T.toman(deposit)]] : []), ['به نام', c.name], ['موبایل', T.faNum(T.maskPhone(c.phone))]],
      guard: deposit ? 'با تأیید، این وقت برایتان نگه داشته می‌شود و به درگاه پرداخت می‌روید. نوبت پس از پرداخت موفق قطعی می‌شود.' : 'با تأیید، نوبت ثبت می‌شود.',
      confirmLabel: deposit ? 'تأیید و پرداخت' : 'تأیید و ثبت' });
  }
  function offerSlots(x, business, service, heading) {
    const { c } = x, t = c.task;
    const r = T.findSlots(db, business, service, t, now());
    x.log('availability', 'ok', { businessId: business.id, detail: { count: r.slots.length } });
    if (!r.slots.length) { x.say(`متأسفانه در دو هفته‌ی آینده وقت خالی برای ${service.name} در ${business.name} پیدا نکردم.`); return; }
    const notes = [];
    if (r.movedFrom) notes.push(`${T.dayLabel(r.movedFrom, r.today)} وقت خالی نداشت؛ نزدیک‌ترین وقت‌ها:`);
    else if (r.relaxed) notes.push('در بازه‌ی ساعتی که گفتید وقتی نبود؛ این‌ها نزدیک‌ترین‌اند:');
    x.say([heading + ':', ...notes].join('\n'));
    const list = setList(c, 'slot', r.slots.map(s => ({ start: s.start })));
    const groups = [];
    r.slots.forEach((s, i) => {
      const day = T.dayLabel(s.date, r.today);
      if (groups.at(-1)?.day !== day) groups.push({ day, items: [] });
      groups.at(-1).items.push({ i, label: T.hhmm(s.min) });
    });
    x.card({ kind: 'slots', list, groups });
  }

  // ---------- the customer's own bookings ----------
  function myBookings(c) {
    const rows = T.bookingsOf(db, c.phone, now());
    return c.task?.slug ? rows.filter(b => b.slug === c.task.slug) : rows;
  }
  function bookingItems(rows, ops) {
    return rows.map((b, i) => {
      const biz = bizRow(b.business_id);
      return { i, title: `${b.service_name} — ${biz.name}`, sub: T.whenLabel(b.start_ms, biz.timezone, now()),
        status: b.pay_status === 'pending' ? 'در انتظار پرداخت بیعانه' : b.pay_status === 'paid' ? 'بیعانه پرداخت شده' : '',
        href: `/m/${b.id}?t=${b.token}`, ops };
    });
  }
  const OPS = { reschedule: { op: 'reschedule', label: 'جابه‌جایی' }, cancel: { op: 'cancel', label: 'لغو' } };
  function showMine(x) {
    const { c } = x;
    if (needVerified(x, 'دیدن نوبت‌هایتان')) return;
    const rows = myBookings(c);
    x.log('list_bookings', 'ok', { detail: { count: rows.length } });
    c.task = null;
    if (!rows.length) { x.say('نوبت فعالی با این شماره پیدا نکردم.'); return chips(x); }
    const list = setList(c, 'booking', rows.map(b => ({ id: b.id })));
    x.say(rows.length === 1 ? 'این نوبت فعال شماست:' : `${T.faNum(rows.length)} نوبت فعال دارید:`);
    x.card({ kind: 'bookings', list, items: bookingItems(rows, [OPS.reschedule, OPS.cancel]) });
  }
  function showPay(x) {
    const { c } = x, t = c.task;
    if (needVerified(x, 'دیدن وضعیت پرداخت')) return;
    if (t.payInfo) x.say('بیعانه (اگر سالن بخواهد) هنگام ثبت نوبت و از درگاه امن پرداخت می‌شود. نوبت‌یار هیچ‌وقت شماره‌ی کارت یا رمز شما را نمی‌پرسد.');
    const rows = myBookings(c);
    x.log('pay_status', 'ok', { detail: { count: rows.length } });
    c.task = null;
    if (!rows.length) return x.say('نوبت فعالی با این شماره پیدا نکردم.');
    x.say(rows.map(b => {
      const biz = bizRow(b.business_id);
      const st = b.pay_status === 'paid' ? 'بیعانه پرداخت شده است' : b.pay_status === 'pending' ? 'بیعانه هنوز پرداخت نشده؛ اگر پرداخت نشود، وقت آزاد می‌شود' : 'بیعانه ندارد';
      return `• ${b.service_name} در ${biz.name}، ${T.whenLabel(b.start_ms, biz.timezone, now())}: ${st}.`;
    }).join('\n'));
  }
  function continueChange(x) {
    const { c } = x, t = c.task, verb = t.kind === 'cancel' ? 'لغو' : 'جابه‌جایی';
    if (needVerified(x, `${verb} نوبت`)) return;
    if (!t.bookingId) {
      const rows = myBookings(c);
      x.log('list_bookings', 'ok', { detail: { count: rows.length } });
      if (!rows.length) { c.task = null; x.say('نوبت فعالی با این شماره پیدا نکردم.'); return chips(x); }
      if (rows.length > 1) {
        const list = setList(c, 'booking', rows.map(b => ({ id: b.id })));
        x.say(`کدام نوبت را ${t.kind === 'cancel' ? 'لغو' : 'جابه‌جا'} کنم؟`);
        return x.card({ kind: 'bookings', list, items: bookingItems(rows, [OPS[t.kind]]) });
      }
      t.bookingId = rows[0].id;
    }
    const b = getBooking(db, t.bookingId);
    if (b.customer_phone !== c.phone || b.status !== 'confirmed') { c.task = null; return x.say('این نوبت در فهرست نوبت‌های فعال شما نیست.'); }
    const biz = bizRow(b.business_id), when = T.whenLabel(b.start_ms, biz.timezone, now());
    if (b.start_ms - now() < biz.cancel_cutoff_min * 60000) {
      c.task = null;
      return x.say(`زمان ${verb} آنلاین این نوبت گذشته است (تا ${cutoffText(biz.cancel_cutoff_min)} قبل از نوبت ممکن است). لطفاً با سالن تماس بگیرید${biz.phone ? ': ' + T.faNum(biz.phone) : '.'}`);
    }
    if (t.kind === 'cancel') {
      const id = T.createConfirmation(db, { conversationId: c.id, action: 'cancel', args: { bookingId: b.id }, phone: c.phone, businessId: biz.id }, now());
      c.awaitingConfirm = true;
      x.log('prepare_cancel', 'ok', { businessId: biz.id });
      x.say('مطمئنید این نوبت لغو شود؟');
      return x.card({ kind: 'confirm', id, danger: true, title: 'لغو نوبت', expiresInSec: T.CONFIRM_TTL_MS / 1000,
        rows: [['سالن', biz.name], ['خدمت', b.service_name], ['زمان', when]],
        guard: 'با تأیید، نوبت لغو می‌شود و این کار برگشت ندارد.' + (b.pay_status === 'paid' ? ' بازگشت بیعانه طبق قوانین سالن انجام می‌شود.' : ''),
        confirmLabel: 'بله، لغو شود' });
    }
    const service = getService(db, biz.id, b.service_id);
    if (!t.start) {
      if (!t.date && !t.time && !t.earliest) {
        x.say(`نوبت ${b.service_name} در ${biz.name} (${when}) را به چه روز و ساعتی جابه‌جا کنم؟`);
        return chips(x, ['فردا', 'پس‌فردا عصر', 'زودترین وقت']);
      }
      return offerSlots(x, biz, service, `وقت‌های خالی برای جابه‌جایی ${b.service_name}`);
    }
    const id = T.createConfirmation(db, { conversationId: c.id, action: 'reschedule', args: { bookingId: b.id, start: t.start }, phone: c.phone, businessId: biz.id }, now());
    c.awaitingConfirm = true;
    x.log('prepare_reschedule', 'ok', { businessId: biz.id });
    x.say('جزئیات جابه‌جایی را بررسی کنید:');
    x.card({ kind: 'confirm', id, title: 'جابه‌جایی نوبت', expiresInSec: T.CONFIRM_TTL_MS / 1000,
      rows: [['سالن', biz.name], ['خدمت', b.service_name], ['از', when], ['به', T.whenLabel(Date.parse(t.start), biz.timezone, now())]],
      guard: 'با تأیید، زمان نوبت عوض می‌شود.', confirmLabel: 'تأیید جابه‌جایی' });
  }
  const cutoffText = min => (min >= 60 && min % 60 === 0 ? `${T.faNum(min / 60)} ساعت` : `${T.faNum(min)} دقیقه`);

  // ---------- commit (the only place that changes bookings) ----------
  async function commit(x, token) {
    const { c } = x;
    const cl = T.claimConfirmation(db, token, c.id, now());
    if (cl.state === 'unknown') return x.say('این تأییدیه معتبر نیست.');
    if (cl.state === 'running') return x.say('در حال انجام است؛ چند لحظه صبر کنید.');
    if (cl.state === 'done') return showResult(x, cl.row.action, cl.result, true);
    if (cl.state === 'expired') {
      c.awaitingConfirm = false;
      x.say('مهلت تأیید (۵ دقیقه) تمام شد.');
      return c.task ? resume(x) : chips(x);
    }
    c.awaitingConfirm = false;
    const { row, args } = cl;
    let result;
    try {
      if (!verified(c) || c.phone !== row.phone) throw new AppError(403, 'phone_unverified', 'Verify the phone number again');
      if (row.action === 'book') {
        const business = getBusiness(db, args.slug);
        const data = await placeBooking(business, { serviceId: args.serviceId, start: args.start, name: args.name, phone: row.phone, phoneProof: c.proof, channel: 'assistant' }, { requireProof: true });
        result = { ok: true, bookingId: data.id, payUrl: data.payUrl || null, depositToman: data.depositToman || 0 };
      } else {
        checkPhoneProof(db, c.proof, row.phone, now());
        const b = getBooking(db, args.bookingId);
        if (b.customer_phone !== row.phone) throw new AppError(403, 'not_yours', 'Not your booking');
        if (row.action === 'cancel') await afterCancel(cancelBooking(db, b.id, b.token, now()));
        else rescheduleBooking(db, b.id, b.token, args.start, now());
        result = { ok: true, bookingId: b.id };
      }
    } catch (e) {
      if (!(e instanceof AppError)) { T.finishConfirmation(db, row.id, { ok: false, error: 'server_error' }); throw e; }
      result = { ok: false, error: e.code };
    }
    T.finishConfirmation(db, row.id, result);
    x.log('commit_' + row.action, result.ok ? 'ok' : result.error, { businessId: row.business_id, detail: result.bookingId ? { bookingId: result.bookingId } : null });
    showResult(x, row.action, result, false);
  }
  function showResult(x, action, result, replay) {
    const { c } = x;
    if (!result.ok) {
      x.card({ kind: 'result', ok: false, title: 'انجام نشد', text: errFa(result.error) });
      if (replay) return;
      if (c.task && ['slot_taken', 'too_soon', 'too_far'].includes(result.error)) { c.task.start = null; return resume(x); }
      if (c.task && result.error === 'phone_unverified') { c.proofUntil = 0; return resume(x); }
      c.task = null;
      return;
    }
    const b = getBooking(db, result.bookingId), biz = bizRow(b.business_id);
    const rows = [['سالن', biz.name], ['خدمت', b.service_name], ['زمان', T.whenLabel(b.start_ms, biz.timezone, now())]];
    if (!replay) { c.task = null; c.list = null; c.slug = null; }
    if (action === 'book' && result.payUrl && b.pay_status === 'pending' && b.status === 'confirmed') {
      x.say('وقت برایتان نگه داشته شد. برای قطعی شدن نوبت، بیعانه را از درگاه بپردازید.');
      return x.card({ kind: 'pay', title: 'پرداخت بیعانه', amount: T.toman(result.depositToman), href: result.payUrl, rows,
        note: 'اگر پرداخت در چند دقیقه انجام نشود، این وقت آزاد می‌شود. شماره‌ی کارت را فقط در صفحه‌ی درگاه وارد کنید.' });
    }
    const title = action === 'book' ? 'نوبت ثبت شد' : action === 'cancel' ? 'نوبت لغو شد' : 'نوبت جابه‌جا شد';
    x.card({ kind: 'result', ok: true, title, rows, link: action === 'cancel' ? null : { href: `/m/${b.id}?t=${b.token}`, label: 'مشاهده و مدیریت نوبت' } });
  }

  // ---------- support answers ----------
  function info(x, kind, text) {
    const { c } = x;
    const slug = T.matchBusiness(db, text)?.slug || c.slug;
    if (!slug) { c.infoKind = kind; return x.say('درباره‌ی کدام سالن؟ اسمش را بنویسید.'); }
    c.infoKind = null; c.slug = slug;
    const f = T.businessFacts(db, getBusiness(db, slug), now(), { paymentsOn });
    x.log('business_info', kind, { businessId: getBusiness(db, slug).id });
    if (kind === 'hours') {
      const lines = [6, 0, 1, 2, 3, 4, 5].map(d => `${T.WEEKDAY_FA[d]}: ${f.hours[d].intervals.length ? f.hours[d].intervals.map(i => `${T.hhmm(i.start)} تا ${T.hhmm(i.end)}`).join('، ') : 'تعطیل'}`);
      const o = f.openNow;
      const nowLine = o.open ? `الان باز است تا ${T.hhmm(o.until)}.`
        : o.next ? `الان بسته است؛ ${o.next.inDays === 0 ? 'امروز' : o.next.inDays === 1 ? 'فردا' : T.WEEKDAY_FA[o.next.weekday]} از ساعت ${T.hhmm(o.next.start)} باز می‌شود.` : 'ساعت کاری ثبت نشده است.';
      x.say(`ساعت کاری ${f.name}:\n${lines.join('\n')}\n${nowLine}`);
    } else if (kind === 'address') {
      x.say(f.address ? `آدرس ${f.name}: ${f.city ? f.city + '، ' : ''}${f.address}` : `${f.name} هنوز آدرس دقیق ثبت نکرده است.`);
      x.card({ kind: 'link', href: `/book/${slug}`, label: `صفحه‌ی ${f.name}` });
    } else if (kind === 'price') {
      x.say(`خدمات ${f.name}:\n` + f.services.map(s => `• ${s.name}: ${s.price ? T.toman(s.price) : 'قیمت در سالن'} (${T.faNum(s.duration_min)} دقیقه)`).join('\n'));
      chips(x, f.services.slice(0, 3).map(s => `نوبت ${s.name} در ${f.name}`));
    } else {
      x.say(`در ${f.name} لغو یا جابه‌جایی آنلاین تا ${cutoffText(f.cancelCutoffMin)} قبل از نوبت ممکن است.`
        + (f.depositPercent ? ` برای ثبت نوبت، ${T.faNum(f.depositPercent)}٪ مبلغ به‌عنوان بیعانه آنلاین گرفته می‌شود.` : ''));
    }
  }

  return { handle, prune: t => store.prune(t) };
}
