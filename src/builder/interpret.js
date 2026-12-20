// Business builder (V1): turns what the owner says or types into builder operations, plus the questions still needed.
// Rule-based Persian (and basic English), no AI model: every rule is predictable and tested. A language model can later
// produce the same operations; they go through the same validation either way. Nothing here touches the database.
import { latinDigits } from '../text.js';
import { PALETTE } from './ops.js';

const WEEK = [6, 0, 1, 2, 3, 4, 5]; // Saturday first, as the Iranian week; values are JS weekdays (0 = Sunday)
export const DAY_FA = { 6: 'شنبه', 0: 'یکشنبه', 1: 'دوشنبه', 2: 'سه‌شنبه', 3: 'چهارشنبه', 4: 'پنجشنبه', 5: 'جمعه' };
const MODEL_WORDS = [
  ['wholesale', /عمده|پخش\s*کننده|توزیع\s*کننده|wholesale|distributor/i],
  ['catalog', /تولید\s*کننده|تولیدی|کارخانه|سازنده\s*(?:ی)?\s*(?:قطعات|محصولات)|manufactur|factory/i],
  ['services', /آرایشگ|آرایش|سالن|باربر|پیرایش|ناخن|مژه|ابرو|اسپا|ماساژ|کلینیک|مطب|دندان|پوست|زیبایی|barber|salon|clinic|spa|nail|dentist|beauty/i],
  ['retail', /فروشگاه|مغازه|بوتیک|می\s*‌?فروشم|فروش\s|پوشاک|لباس|کفش|عطر|لوازم|shop|store|boutique|sell/i],
];
const COLOR_WORDS = [
  ['black', /مشکی|سیاه|black/i], ['gold', /طلایی|طلا(?!ی)|gold/i], ['white', /سفید|white/i], ['teal', /سبزآبی|فیروزه‌?ای|teal/i],
  ['navy', /سرمه\s*‌?ای|navy/i], ['blue', /آبی|blue/i], ['green', /سبز|green/i], ['purple', /بنفش|یاسی|purple/i], ['pink', /صورتی|pink/i],
  ['red', /قرمز|زرشکی|red/i], ['orange', /نارنجی|orange/i], ['brown', /قهوه\s*‌?ای|brown/i], ['gray', /طوسی|خاکستری|gr[ae]y/i], ['beige', /کرم|بژ|beige/i],
];
const CITIES = ['تهران', 'مشهد', 'اصفهان', 'شیراز', 'تبریز', 'کرج', 'قم', 'اهواز', 'کرمانشاه', 'رشت', 'کرمان', 'ارومیه', 'یزد', 'همدان', 'اراک', 'زنجان', 'قزوین', 'ساری', 'بندرعباس', 'گرگان', 'کیش', 'بابل', 'آمل', 'سنندج', 'خرم‌آباد', 'بوشهر', 'دبی'];
const FILLER = /^(?:و|and|من|ما|هم|با|قیمت|قیمتش|خدمات|خدمت|مثلا|مثلاً|داریم|دارم|برای|هر|یک|یه|که|محصول|محصولات|کالا)\s+|\s+(?:و|هم|است|هست|داریم|دارم|قیمت|قیمتش|میشه|می‌شه|می\s*شود|تومن|تومان|toman|and)$/i;

function normalize(text) {
  return latinDigits(String(text || ''))
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/٫/g, '.')
    .replace(/(\d)[,٬](\d{3})/g, '$1$2').replace(/(\d)[,٬](\d{3})/g, '$1$2')
    .replace(/یک\s*‌?شنبه/g, ' D0 ').replace(/دو\s*‌?شنبه/g, ' D1 ').replace(/سه\s*‌?شنبه/g, ' D2 ').replace(/چهار\s*‌?شنبه/g, ' D3 ')
    .replace(/پنج\s*‌?شنبه/g, ' D4 ').replace(/جمعه/g, ' D5 ').replace(/شنبه/g, ' D6 ')
    .replace(/[ \t]+/g, ' ').trim();
}
const clauses = t => t.split(/[،,.؛;\n!؟?]+/).map(s => s.trim()).filter(Boolean);
const daysIn = c => {
  if (/هر\s*روز|همه\s*روز|کل\s*هفته|تمام\s*روز|every\s*day|daily/i.test(c)) return [...WEEK];
  const range = c.match(/D(\d)\s*(?:تا|الی|-|to)\s*D(\d)/);
  if (range) {
    const a = WEEK.indexOf(Number(range[1])), b = WEEK.indexOf(Number(range[2]));
    return a <= b ? WEEK.slice(a, b + 1) : [...WEEK.slice(a), ...WEEK.slice(0, b + 1)];
  }
  return [...c.matchAll(/D(\d)/g)].map(m => Number(m[1]));
};
const hhmm = (h, m) => `${String(h).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}`;
const TIME = /(?:از\s*)?(?:ساعت\s*)?(\d{1,2})(?::(\d{2}))?\s*(صبح)?\s*(?:تا|الی|-|to)\s*(?:ساعت\s*)?(\d{1,2})(?::(\d{2}))?\s*(صبح|ظهر|عصر|شب|بعد\s*از\s*ظهر|بعدازظهر|pm)?/i;

/** "۲۰۰ هزار" → 200000; "1.2 میلیون" → 1200000; a bare number under 1000 is read as thousands (said back to the owner). */
function toToman(n, unit) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  if (/میلیون|million/i.test(unit || '')) return Math.round(v * 1_000_000);
  if (/هزار|k|thousand/i.test(unit || '')) return Math.round(v * 1000);
  if (/ریال/.test(unit || '')) return Math.round(v / 10);
  if (/تومان|تومن/.test(unit || '')) return Math.round(v);
  return v < 1000 ? Math.round(v * 1000) : Math.round(v);
}
const cleanName = s => {
  let n = s.replace(/D\d/g, ' ').replace(/[()«»"]/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) n = n.replace(FILLER, '').trim();
  return n;
};
const fa = n => String(n).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
const toman = n => `${fa(Number(n).toLocaleString('en-US').replace(/,/g, '٬'))} تومان`;

/** One chunk of words around a price: "کوتاهی مو ۲۰۰ هزار ۴۵ دقیقه" or "شامپو ۳۸۰ هزار ۱۲ تا". */
function parseItem(chunk) {
  let c = ` ${chunk} `, durationMin, stock, guessedThousands = false;
  c = c.replace(/(\d+)\s*دقیقه|(\d+|یک|یه|نیم)\s*ساعت(\s*و\s*نیم)?|(\d+)\s*min(?:utes?)?/i, (m, mins, hrs, half, en) => {
    if (mins || en) durationMin = Number(mins || en);
    else durationMin = (hrs === 'نیم' ? 0.5 : /یک|یه/.test(hrs) ? 1 : Number(hrs)) * 60 + (half ? 30 : 0);
    return ' ';
  });
  c = c.replace(/(?:موجودی\s*)?(\d+)\s*(?:تا|عدد|دونه|دانه|بسته|کارتن|جفت|pcs|units?)(?!\s*\d)/i, (m, n) => { stock = Number(n); return ' '; });
  const pm = c.match(/(\d+(?:\.\d+)?)\s*(هزار|میلیون|تومان|تومن|ریال|k\b|thousand|million)?(?:\s*(تومان|تومن|toman))?/i);
  if (!pm) return null;
  const price = toToman(pm[1], pm[2] || pm[3]);
  if (!pm[2] && !pm[3] && Number(pm[1]) < 1000) guessedThousands = true;
  const name = cleanName(c.replace(pm[0], ' '));
  if (name.length < 2 || /^\d+$/.test(name)) return null;
  return { name: name.slice(0, 60), price, durationMin, stock, guessedThousands };
}

/**
 * text: what the owner said. currentModel: the business model saved so far. pending: items from the previous turn that
 * still needed a duration (the answer "۴۵ دقیقه" fills them).
 * Returns { model, ops, pending, questions, notes, summary } — summary lines are Persian, one per operation.
 */
export function interpret(text, { currentModel = 'services', pending = [] } = {}) {
  const t = normalize(text);
  const ops = [], questions = [], notes = [], left = [];
  let model = null;
  // The business type is only taken from a sentence about the owner ("من آرایشگرم", "I am a barber", "فروشگاهم را بساز"),
  // so "اصلاح ابرو را حذف کن" does not change it.
  const aboutMe = /(?:^|\s)(?:من|ما)\s|هستم|هستیم|\S(?:گر|دار|فروش|کننده|ساز)م(?:\s|$)|دارم|داریم|برام|برایم|بساز|راه\s*بنداز|I am|I'm|my (?:business|shop|salon|store)|build|create/i.test(t);
  if (aboutMe) for (const [m, re] of MODEL_WORDS) if (re.test(t)) { model = m; break; }
  const effModel = model || currentModel;
  if (model) { ops.push({ op: 'set_model', model });  }

  // Answers to last turn's questions: durations fill the pending services in order (one duration fills all).
  const stillPending = [];
  if (Array.isArray(pending) && pending.length) {
    const durs = [...t.matchAll(/(\d+)\s*دقیقه|(\d+|یک|یه|نیم)\s*ساعت(\s*و\s*نیم)?/g)].map(m => m[1] ? Number(m[1]) : (m[2] === 'نیم' ? 30 : /یک|یه/.test(m[2]) ? 60 : Number(m[2]) * 60) + (m[3] ? 30 : 0));
    pending.slice(0, 30).forEach((p, i) => {
      const d = durs.length === 1 ? durs[0] : durs[i];
      if (d && p && typeof p.name === 'string' && Number.isInteger(p.price)) { ops.push({ op: 'upsert_service', name: p.name.slice(0, 60), durationMin: d, price: p.price });  }
      else if (p && typeof p.name === 'string') stillPending.push(p);
    });
    if (durs.length) { if (stillPending.length) questions.push(`مدت «${stillPending[0].name}» چند دقیقه است؟`); return { model, ops, pending: stillPending, questions, notes, summary: ops.map(describe) }; }
  }

  for (const c of clauses(t)) {
    const days = daysIn(c);
    const tm = c.match(TIME);
    if (tm && Number(tm[1]) <= 24 && Number(tm[4]) <= 24 && !/هزار|میلیون|تومان|تومن/.test(c)) {
      let sh = Number(tm[1]), eh = Number(tm[4]);
      if (/ظهر|عصر|شب|بعد|pm/i.test(tm[6] || '') && eh < 12) eh += 12;
      if (eh <= sh && eh < 12) eh += 12;
      if (eh === 24) eh = 23;
      const start = hhmm(sh, tm[2]), end = hhmm(eh, eh === 23 && Number(tm[4]) === 24 ? 59 : tm[5]);
      const useDays = days.length ? days : [...WEEK];
      ops.push({ op: 'set_hours', days: useDays, start, end });
      
      if (!days.length) notes.push('روزهای کاری گفته نشد؛ همهٔ روزها در نظر گرفته شد. اگر روزی تعطیل است بگویید، مثلاً «جمعه تعطیل».');
      continue;
    }
    if (/تعطیل|بسته‌?ایم|بسته هستیم|closed/i.test(c) && days.length) {
      for (const d of days) { ops.push({ op: 'close_day', weekday: d });  }
      continue;
    }
    if (/رنگ|colou?r/i.test(c)) {
      const found = COLOR_WORDS.filter(([, re]) => re.test(c)).map(([k]) => k);
      const ordered = found.sort((a, b) => c.search(COLOR_WORDS.find(x => x[0] === a)[1]) - c.search(COLOR_WORDS.find(x => x[0] === b)[1]));
      if (ordered.length) { ops.push({ op: 'set_theme', primary: ordered[0], ...(ordered[1] && { accent: ordered[1] }) });  continue; }
    }
    if (/ارسال|پیک|تحویل|delivery|pickup/i.test(c) && !/درصد/.test(c)) {
      const fee = c.match(/(\d+(?:\.\d+)?)\s*(هزار|میلیون|تومان|تومن)?/);
      if (/نداریم|نمی\s*‌?فرستیم|فقط\s*(?:تحویل\s*)?حضوری|no delivery/i.test(c)) { ops.push({ op: 'set_shop', delivery: false, pickup: true }); continue; }
      if (/فقط\s*(?:ارسال|پیک)|only delivery/i.test(c)) { ops.push({ op: 'set_shop', delivery: true, pickup: false, ...(fee && { deliveryFee: toToman(fee[1], fee[2]) }) }); continue; }
      if (/رایگان|free/i.test(c)) { ops.push({ op: 'set_shop', delivery: true, deliveryFee: 0 }); continue; }
      if (fee || /داریم|می\s*‌?فرستیم|ارسال\s*می|delivery/i.test(c)) { ops.push({ op: 'set_shop', delivery: true, ...(fee && { deliveryFee: toToman(fee[1], fee[2]) }) }); continue; }
    }
    const dep = c.match(/(\d+)\s*درصد\s*بیعانه|بیعانه\s*(?:را\s*)?(\d+)\s*درصد/);
    if (dep) { const p = Number(dep[1] || dep[2]); ops.push({ op: 'set_deposit', percent: p });  continue; }
    const adj = c.match(/(\d+)\s*(?:درصد|%|percent)/i);
    if (adj && /قیمت|price/i.test(c)) {
      const down = /کاهش|کم|ارزان|پایین|تخفیف|decrease|lower|reduce/i.test(c);
      const target = /خدمات|خدمت|services?/i.test(c) ? 'services' : /محصول|کالا|عمده|products?/i.test(c) ? 'products' : 'all';
      const pct = Number(adj[1]) * (down ? -1 : 1);
      ops.push({ op: 'adjust_prices', target, percent: pct });
      
      continue;
    }
    const staff = c.match(/همکار(?:م|ام|ان|ها|انم)?\s*(?::|هم)?\s*(.+)$/) || c.match(/^(.+?)\s+هم\s+(?:اینجا\s+)?(?:کار\s*می\s*‌?کن|آرایشگر|همکار)/);
    if (staff && !/\d/.test(staff[1])) {
      for (const n of staff[1].split(/\s+و\s+|\s*،\s*/).map(x => cleanName(x.replace(/^(?:من|ما)\s+/, ''))).filter(x => x.length >= 2 && x.length <= 40)) { ops.push({ op: 'add_staff', name: n });  }
      continue;
    }
    const rm = c.match(/^(.+?)\s+(?:را|رو)\s+(?:بردار|حذف\s*کن|پاک\s*کن)/) || c.match(/^(?:remove|delete)\s+(.+)$/i);
    if (rm) { const n = cleanName(rm[1]); if (n.length >= 2) { ops.push({ op: 'remove_service', name: n });  } continue; }
    const nm = c.match(/(?:اسم|نام)\s*(?:سالن|آرایشگاه|فروشگاه|مغازه|کسب\s*‌?و\s*‌?کار|برند|شرکت|مجموعه|کارگاه)?\s*(?:م|مون|ما|من|ش)?\s+(.+)$/) || c.match(/به\s+(?:اسم|نام)\s+(.+)$/) || c.match(/(?:name is|called)\s+(.+)$/i);
    if (nm) {
      let n = nm[1].replace(/\s+(?:است|هست|میباشد|می‌باشد)$/, '').trim();
      if (/[اوی]ست$/.test(n) && n.length > 4) n = n.slice(0, -2); // "لیلاست" → "لیلا"
      n = cleanName(n);
      if (n.length >= 2 && n.length <= 60) { ops.push({ op: 'set_profile', name: n });  }
      const city = CITIES.find(x => c.includes(x)); if (city) { ops.push({ op: 'set_profile', city });  }
      continue;
    }
    left.push(c);
  }
  const city = CITIES.find(x => left.some(c => c.includes(x)));
  if (city && !ops.some(o => o.city)) { ops.push({ op: 'set_profile', city });  }

  // "کوتاهی ۲۰۰ هزار، ۴۵ دقیقه": a clause that is only a duration or a count belongs to the item before it.
  for (let i = left.length - 1; i > 0; i--)
    if (/^(?:و\s*)?(?:\d+|یک|یه|نیم)\s*(?:دقیقه|ساعت(?:\s*و\s*نیم)?|تا|عدد|دونه|دانه|بسته|کارتن|جفت|min(?:utes?)?|pcs|units?)$/i.test(left[i].trim())) { left[i - 1] += ` ${left[i]}`; left.splice(i, 1); }
  // What is left: items with prices. Chunks without a digit belong to the next chunk ("اصلاح مو و ریش ۳۰۰").
  for (const c of left) {
    if (!/\d/.test(c) || /درصد|%/.test(c)) continue;
    const parts = c.replace(new RegExp(CITIES.join('|'), 'g'), ' ').split(/\s+و\s+/);
    const chunks = [];
    for (const p of parts) {
      if (chunks.length && !/[^\d\sهزارمیلیونتومنریالدقیقهساعتتاعدد]/.test(p.replace(/\d/g, ''))) chunks[chunks.length - 1] += ` ${p}`; // "و ۴۵ دقیقه"
      else if (chunks.length && !/\d/.test(chunks[chunks.length - 1])) chunks[chunks.length - 1] += ` و ${p}`;
      else chunks.push(p);
    }
    for (const ch of chunks) {
      const it = parseItem(ch);
      if (!it) continue;
      if (it.guessedThousands) notes.push(`قیمت «${it.name}» را ${toman(it.price)} در نظر گرفتم.`);
      if (effModel === 'services') {
        if (it.durationMin) { ops.push({ op: 'upsert_service', name: it.name, durationMin: it.durationMin, price: it.price });  }
        else { ops.push({ op: 'upsert_service', name: it.name, price: it.price });  stillPending.push({ kind: 'service', name: it.name, price: it.price }); }
      } else {
        ops.push({ op: 'upsert_product', title: it.name, variants: [{ price: it.price, ...(it.stock !== undefined && { stock: it.stock }) }] });
        
        if (it.stock === undefined) notes.push(`موجودی «${it.name}» گفته نشد؛ صفر ثبت می‌شود و «ناموجود» نمایش داده می‌شود تا موجودی را بگویید.`);
      }
    }
  }
  // A new service without a duration cannot be booked yet: keep it out of the operations and ask.
  const pendingNames = new Set(stillPending.map(p => p.name));
  const finalOps = ops.filter(o => !(o.op === 'upsert_service' && o.durationMin === undefined && pendingNames.has(o.name)));
  if (stillPending.length) questions.push(stillPending.length === 1 ? `«${stillPending[0].name}» چند دقیقه طول می‌کشد؟` : `هر کدام از این خدمات چند دقیقه طول می‌کشد؟ ${stillPending.map(p => `«${p.name}»`).join('، ')} (به همین ترتیب بگویید، یا یک عدد برای همه)`);
  if (!finalOps.some(o => /^upsert_|remove_|adjust_|set_hours|close_day|add_staff|set_theme|set_deposit|set_shop/.test(o.op)) && !stillPending.length && !questions.length) questions.push(effModel === 'services' ? 'خدمات و قیمت‌هایتان را بگویید، مثلاً «کوتاهی مو ۲۰۰ هزار، ۴۵ دقیقه».' : 'محصولات و قیمت‌هایتان را بگویید، مثلاً «شامپو ۳۸۰ هزار، ۱۲ تا».');
  return { model, ops: finalOps, pending: stillPending, questions, notes, summary: finalOps.map(describe) };
}

const COLOR_FA = { black: 'مشکی', gold: 'طلایی', white: 'سفید', teal: 'فیروزه‌ای', navy: 'سرمه‌ای', blue: 'آبی', green: 'سبز', purple: 'بنفش', pink: 'صورتی', red: 'قرمز', orange: 'نارنجی', brown: 'قهوه‌ای', gray: 'طوسی', beige: 'کرم' };
const MODEL_FA = { services: 'خدمات با نوبت‌دهی', retail: 'فروشگاه', wholesale: 'عمده‌فروشی', catalog: 'کاتالوگ محصولات' };
/** One Persian line per operation, shown to the owner before anything is saved. */
export function describe(o) {
  switch (o.op) {
    case 'set_model': return `نوع کسب‌وکار: ${MODEL_FA[o.model]}`;
    case 'set_profile': return [o.name && `نام: ${o.name}`, o.city && `شهر: ${o.city}`, o.about && 'معرفی', o.phone && `تلفن: ${fa(o.phone)}`].filter(Boolean).join('، ');
    case 'set_theme': return `رنگ‌ها: ${[o.primary, o.accent].filter(Boolean).map(c => COLOR_FA[c]).join(' و ')}`;
    case 'set_hours': return `ساعت کاری ${o.days.length === 7 ? 'همهٔ روزها' : o.days.map(d => DAY_FA[d]).join('، ')}: ${fa(o.start)} تا ${fa(o.end)}`;
    case 'close_day': return `${DAY_FA[o.weekday]} تعطیل`;
    case 'set_deposit': return `بیعانهٔ آنلاین: ${fa(o.percent)} درصد`;
    case 'set_shop': return [o.delivery === true && `ارسال: دارد${o.deliveryFee !== undefined ? `، هزینه ${o.deliveryFee ? toman(o.deliveryFee) : 'رایگان'}` : ''}`, o.delivery === false && 'ارسال: ندارد', o.pickup === true && 'تحویل حضوری: دارد', o.pickup === false && 'تحویل حضوری: ندارد'].filter(Boolean).join('، ');
    case 'adjust_prices': return `${{ all: 'همهٔ قیمت‌ها', services: 'قیمت خدمات', products: 'قیمت محصولات' }[o.target]} ${fa(Math.abs(o.percent))} درصد ${o.percent < 0 ? 'کمتر' : 'بیشتر'} (گرد به هزار تومان)`;
    case 'add_staff': return `همکار: ${o.name}`;
    case 'remove_service': return `حذف خدمت «${o.name}»`;
    case 'upsert_service': return `خدمت «${o.name}»${o.price !== undefined ? `: ${toman(o.price)}` : ''}${o.durationMin ? `، ${fa(o.durationMin)} دقیقه` : ''}`;
    case 'upsert_product': return `محصول «${o.title}»: ${o.variants.map(v => `${v.label ? v.label + ' ' : ''}${toman(v.price)}${v.stock !== undefined ? `، موجودی ${fa(v.stock)}` : ''}`).join(' / ')}`;
    case 'set_modules': return 'بخش‌های صفحه';
    default: return o.op;
  }
}
