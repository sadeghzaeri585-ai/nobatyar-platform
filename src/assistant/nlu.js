// Rule-based Persian understanding for the customer assistant (no model, no network).
// Turns one message into { intent, date, time window, flags, phone, ordinal }. The conversation engine decides what to do.
// It sits behind the same interface a language model could replace later (see engine.js).
import { latinDigits } from '../text.js';
import { normalizePhone } from '../phone.js';
import { weekdayOf } from '../time.js';

/** Letters, digits and spacing normalised, but word boundaries kept (unlike faNorm, which drops spaces). */
export function norm(s) {
  return latinDigits(s)
    .replace(/[يىئ]/g, 'ی').replace(/ك/g, 'ک').replace(/ة/g, 'ه').replace(/[أإٱ]/g, 'ا').replace(/ؤ/g, 'و')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[‌‍]/g, ' ')
    .replace(/[؟?!،,.;«»"()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

export const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const NUM_WORDS = { یک: 1, دو: 2, سه: 3, چهار: 4, پنج: 5, شش: 6, شیش: 6, هفت: 7, هشت: 8, نه: 9, ده: 10, یازده: 11, دوازده: 12 };
const WORD = Object.keys(NUM_WORDS).sort((a, b) => b.length - a.length).join('|');
const PART_RE = 'صبح|ظهر|بعد ?از ?ظهر|عصر|شب';
const WEEKDAYS = [[/یک ?شنبه/, 0], [/دو ?شنبه/, 1], [/سه ?شنبه/, 2], [/چهار ?شنبه/, 3], [/پنج ?شنبه/, 4], [/جمعه/, 5], [/(^|\s)شنبه/, 6]];
const MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
// Minutes from local midnight.
export const PARTS = { morning: [8 * 60, 12 * 60], noon: [12 * 60, 15 * 60], afternoon: [15 * 60, 19 * 60], night: [19 * 60, 24 * 60] };

const INTENTS = [
  ['policy', /(سیاست|قانون|قوانین|شرایط) ?(لغو|کنسلی|کنسل)/],
  ['pay_status', /وضعیت (پرداخت|بیعانه)|پرداخت(م)? (شد|انجام شد|موفق|رسید)|بیعانه(م)? (پرداخت )?(شد|رسید)|پول(م)? (رسید|رفت)/],
  ['cancel', /لغو|کنسل|نمی ?خوام بیام|نمیام/],
  ['reschedule', /جابه ?جا|جا به جا|عوض کن|تغییر (بده|بدی|زمان|ساعت|روز)|عقب بنداز|جلو بنداز/],
  ['mine', /نوبت( ?ها)?ی? ?(من|خودم)|نوبتام|نوبت هام|رزرو( ?ها)?ی? ?من|رزروهام|نوبتم/],
  ['pay', /پرداخت|بیعانه|چقدر (باید )?(بدم|بپردازم|بریزم|پرداخت)|مبلغ/],
  ['hours', /ساعت (کاری|کار)|تا (کی|چه ساعتی) باز|کی باز|باز (است|ه|هست|هستن|هستید)|بسته (است|ه)|تعطیل/],
  ['address', /آدرس|کجاست|کجا (هست|است|هستن|هستید)|نشانی|مسیر|لوکیشن|چطور (برم|بیام)/],
  ['price', /قیمت|چند(ه| است| میشه| می شود| در میاد)|تعرفه|هزینه|خدمات|چه کارهایی|چه خدماتی/],
  ['help', /کمک|راهنما|چه (کار|کاری|کارهایی) (می ?تونی|می ?کنی|بلدی)/],
  ['book', /نوبت|رزرو|وقت (بگیر|می ?خوام|میخواستم|دارید|خالی)|زودترین|اولین وقت|برام بگیر/],
  ['greet', /^(سلام|درود|وقت (بخیر|به خیر)|صبح (بخیر|به خیر)|عصر (بخیر|به خیر))/],
];

function jalaliMonthDay(ymd) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-u-ca-persian', { timeZone: 'UTC', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date(ymd + 'T12:00:00Z')).map(x => [x.type, x.value]));
  return [Number(p.month), Number(p.day)];
}

/** Resolves a spoken date to YYYY-MM-DD relative to `today` (the business-local date). */
export function parseDate(t, today, maxDays = 120) {
  if (/(^|\s)امروز/.test(t)) return today;
  if (/پس ?فردا/.test(t)) return addDays(today, 2);
  if (/(^|\s)فردا/.test(t)) return addDays(today, 1);
  const m = t.match(new RegExp(`(\\d{1,2}) ?(${MONTHS.join('|')})`));
  if (m) {
    const want = [MONTHS.indexOf(m[2]) + 1, Number(m[1])];
    for (let i = 0; i <= maxDays; i++) { const d = addDays(today, i), [mo, da] = jalaliMonthDay(d); if (mo === want[0] && da === want[1]) return d; }
    return null;
  }
  for (const [re, wd] of WEEKDAYS) {
    if (re.test(t)) {
      let k = (wd - weekdayOf(today) + 7) % 7;
      if (k === 0 && /(بعد|آینده|دیگه|دیگر)/.test(t)) k = 7;
      return addDays(today, k);
    }
  }
  return null;
}

function hourOf(n, part) {
  if (n >= 13) return n;
  if (part === 'morning') return n === 12 ? 12 : n;
  if (part && n < 12) return n + 12; // "پنج عصر", "دو ظهر"
  if (!part && n < 8) return n + 12; // "ساعت ۵" alone means 17:00 for a salon
  return n;
}
function partOf(t) {
  if (/بعد ?از ?ظهر|عصر/.test(t)) return 'afternoon';
  if (/صبح/.test(t)) return 'morning';
  if (/ظهر/.test(t)) return 'noon';
  if (/(^|\s)شب/.test(t)) return 'night';
  return null;
}

/** Time preference: { from, to } window and/or { at } in minutes; null when nothing was said. */
export function parseTime(t) {
  // Number words only next to time words, so "سه شنبه" and "نه" (no) are left alone.
  t = t.replace(new RegExp(`(ساعت|از|تا|بعد از|قبل از) (${WORD})(?= |$)`, 'g'), (_, p, w) => `${p} ${NUM_WORDS[w]}`)
    .replace(new RegExp(`(^| )(${WORD}) (?=${PART_RE})`, 'g'), (_, s, w) => `${s}${NUM_WORDS[w]} `);
  const part = partOf(t);
  const T = '(\\d{1,2})(?::(\\d{2}))?( و نیم)?';
  const toMin = (h, mm, half) => hourOf(Number(h), part) * 60 + (mm ? Number(mm) : half ? 30 : 0);
  const out = {};
  const after = t.match(new RegExp(`(?<!قبل )(?:بعد از|بعداز|از) (?:ساعت )?${T}`));
  const before = t.match(new RegExp(`(?:قبل از|تا) (?:ساعت )?${T}`));
  if (after) out.from = toMin(after[1], after[2], after[3]);
  if (before) out.to = toMin(before[1], before[2], before[3]);
  if (!after && !before) {
    const at = t.match(new RegExp(`ساعت ${T}`)) || t.match(new RegExp(`${T} (?=${PART_RE})`));
    if (at) out.at = toMin(at[1], at[2], at[3]);
  }
  if (part && out.from == null && out.to == null && out.at == null) [out.from, out.to] = PARTS[part];
  if (out.from != null && out.to != null && out.to <= out.from) delete out.to;
  return Object.keys(out).length ? out : null;
}

export function parsePhone(t) {
  const m = latinDigits(t).replace(/(\d)[\s-]+(?=\d)/g, '$1').match(/(?:\+98|0098|0)?9\d{9}/);
  return m ? normalizePhone(m[0]) : null;
}

/** One message → structured meaning. `today` is YYYY-MM-DD in the platform's timezone. */
export function understand(text, today) {
  const t = norm(text);
  const intent = (INTENTS.find(([, re]) => re.test(t)) || [null])[0];
  const ord = t.match(/(^| )(اولی|اول|یکمی|دومی|دوم|سومی|سوم|گزینه ?(\d))( |$)/);
  const ordinal = ord ? (ord[3] ? Number(ord[3]) - 1 : /^اول|یکم/.test(ord[2]) ? 0 : /^دوم/.test(ord[2]) ? 1 : 2) : null;
  return {
    text: t, intent,
    date: parseDate(t, today),
    time: parseTime(t),
    earliest: /زودترین|اولین (وقت|نوبت|زمان)|هر ?چه زودتر|سریع ?ترین|نزدیک ?ترین (زمان|وقت|نوبت)/.test(t),
    nearby: /نزدیک (من|خودم|اینجا|خونه)|اطراف|دور و ?بر|همین نزدیکی|نزدیکم|نزدیک ?ترین (سالن|آرایشگاه|جا|مجموعه|کلینیک)/.test(t),
    gender: /(متخصص|آرایشگر|همکار|پزشک|دکتر)? ?(خانم|زن)( |$)|(آقا|مرد)( |$)/.test(t) && /(متخصص|آرایشگر|همکار|پزشک|دکتر|خانم باشه|آقا باشه)/.test(t),
    yes: /^(بله|آره|اره|باشه|حتما|اوکی|ok|okay|درسته|موافقم|بلی|همین|همینو|همین رو|رزرو کن|ثبت کن)( |$)/.test(t),
    no: /^(نه|خیر|نخیر|نمی ?خوام|بیخیال|ولش کن)( |$)/.test(t) && !/^نه (صبح|عصر|شب)/.test(t),
    phone: parsePhone(text),
    ordinal,
  };
}
