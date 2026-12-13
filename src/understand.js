// Smart search, phase 5 of «کشف خدمات و جست‌وجوی هوشمند»: one sentence (typed or spoken) → search parameters.
// «فردا یه دندون‌پزشک نزدیکم برای ایمپلنت» or «Find a dentist near me for dental implants tomorrow»
//   → service dental-implant, category dental, date tomorrow, near me; or one short clarifying question with options.
// Rule-based (no model, no network), on top of the assistant's nlu.js and the catalog's names and synonyms in the DB.
// It only reads. Voice never reaches the server: the browser turns speech into text (Web Speech API) on the device.
// The text is not stored or logged.
import { bad } from './errors.js';
import { faNorm } from './text.js';
import { utcMsToLocal, weekdayOf } from './time.js';
import { norm, parseDate, parseTime, addDays, PARTS } from './assistant/nlu.js';
import { DISCOVERABLE, categoryFilter, categoryTree, categoryWhere } from './catalog.js';

const TZ = 'Asia/Tehran';
const MAX_TEXT = 200, MAX_RUN = 4;
const split = s => (s ? s.split('|') : []);
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Spoken forms → written ones, per word («دندون» → «دندان»). */
const COLLOQUIAL = { دندون: 'دندان', دندونا: 'دندانها', دندونم: 'دندانم', ناخون: 'ناخن', ناخونام: 'ناخنهایم', ابروم: 'ابرو', موهام: 'مو', موهامو: 'مو' };
/** Words for a kind of place or professional (not a service): they choose a category. Slug → words. */
const PLACES = {
  dental: ['دندانپزشک', 'دندانپزشکی', 'دندانساز', 'dentist', 'dentists', 'dental clinic'],
  'hair-salon': ['آرایشگاه زنانه', 'سالن زیبایی', 'آرایشگر زنانه', 'hair salon', 'beauty salon', 'salon'],
  barbershop: ['آرایشگاه مردانه', 'آرایشگر مردانه', 'سلمانی', 'پیرایش', 'barber', 'barbershop', 'barber shop'],
  beauty: ['آرایشگاه', 'آرایشگر'],
  'aesthetic-clinic': ['کلینیک زیبایی', 'کلینیک پوست', 'aesthetic clinic'],
  'spa-massage': ['اسپا', 'spa'],
  fitness: ['باشگاه', 'باشگاه ورزشی', 'gym'],
  veterinary: ['دامپزشک', 'دامپزشکی', 'vet', 'veterinarian'],
};
// Persian endings on the last word of a match («ایمپلنتم», «ناخنها»); English plurals.
const SUFFIX = new Set(['ی', 'ها', 'های', 'هایم', 'م', 'ت', 'ش', 'مو', 'رو', 'و', 'ای', 's', 'es']);
// Words that carry no search meaning on their own, or were already read as date, time or place.
const STOP = new Set(('یه یک برای واسه بهر با در تو به از تا را رو و هم که این اون یا یک دونه می میخوام میخواستم خوام خواستم بده بدید کن کنید بکن ' +
  'لطفا لطفاً پیدا بگرد بگردید دنبال هستم میگردم گشتم نوبت وقت رزرو بگیر بگیرم بگیرید میشه ممکنه داری دارید هست باشه خوب خوبه یک جایی جا ' +
  'امروز فردا پس پسفردا شنبه یکشنبه دوشنبه سهشنبه چهارشنبه پنجشنبه جمعه بعد قبل آینده دیگه دیگر ساعت صبح ظهر بعدازظهر عصر شب نیم ' +
  'نزدیک نزدیکم نزدیکی نزدیکترین من خودم اینجا خونه اطراف دور بر همین زودترین اولین سریعترین هرچه زودتر ' +
  'فروردین اردیبهشت خرداد تیر مرداد شهریور مهر آبان آذر دی بهمن اسفند ' +
  'i im i\'m want need would like to a an the for in at on of near me nearby around close closest nearest find book booking appointment please ' +
  'some get my with and or today tonight tomorrow day after before until by next this morning noon afternoon evening night am pm asap earliest soonest soon possible as ' +
  'sunday monday tuesday wednesday thursday friday saturday دو سه چهار پنج شش شیش هفت هشت نه ده یازده دوازده').split(' '));
const isStop = w => STOP.has(w) || /^\d{1,2}(:\d{2})?$/.test(w) || /^\d{1,2}(am|pm)$/.test(w);

const EN_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
function parseDateEn(t, today) {
  if (/\b(today|tonight)\b/.test(t)) return today;
  if (/\bday after tomorrow\b/.test(t)) return addDays(today, 2);
  if (/\btomorrow\b/.test(t)) return addDays(today, 1);
  const i = EN_DAYS.findIndex(d => new RegExp(`\\b${d}\\b`).test(t));
  if (i < 0) return null;
  let k = (i - weekdayOf(today) + 7) % 7;
  if (k === 0 && /\bnext\b/.test(t)) k = 7;
  return addDays(today, k);
}
function parseTimeEn(t) {
  const H = '(\\d{1,2})(?::(\\d{2}))? ?(am|pm)?';
  const toMin = (h, mm, ap) => { let n = Number(h); if (ap === 'pm' && n < 12) n += 12; else if (ap === 'am' && n === 12) n = 0; else if (!ap && n < 8) n += 12; return n * 60 + (mm ? Number(mm) : 0); };
  const out = {};
  const after = t.match(new RegExp(`\\b(?:after|from) ${H}\\b`)), before = t.match(new RegExp(`\\b(?:before|until|till|by) ${H}\\b`));
  if (after) out.from = toMin(after[1], after[2], after[3]);
  if (before) out.to = toMin(before[1], before[2], before[3]);
  if (!after && !before) { const at = t.match(new RegExp(`\\bat ${H}\\b`)) || t.match(/\b(\d{1,2})(?::(\d{2}))? ?(am|pm)\b/); if (at) out.at = toMin(at[1], at[2], at[3]); }
  if (!Object.keys(out).length) {
    const part = /\bmorning\b/.test(t) ? 'morning' : /\b(noon|lunch)\b/.test(t) ? 'noon' : /\bafternoon\b/.test(t) ? 'afternoon' : /\b(evening|tonight|night)\b/.test(t) ? 'night' : null;
    if (part) [out.from, out.to] = PARTS[part];
  }
  if (out.from != null && out.to != null && out.to <= out.from) delete out.to;
  return Object.keys(out).length ? out : null;
}

/** Cities with discoverable businesses in a category (and its subcategories), busiest first. */
function citiesIn(db, slug) {
  const f = categoryFilter(db, slug);
  if (!f) return [];
  const c = categoryWhere(f);
  return db.prepare(`SELECT b.city AS city, COUNT(*) AS n FROM businesses b WHERE ${[...DISCOVERABLE, c.sql].join(' AND ')} AND b.city IS NOT NULL AND b.city<>''
    GROUP BY b.city ORDER BY n DESC, b.city`).all(...c.args);
}
const catRefOf = c => c && ({ slug: c.slug, name: c.name_fa, nameEn: c.name_en, main: c.main || c.slug });
/** Everything a sentence can be matched against: catalog services (names, synonyms), categories (names, place words), cities. */
function vocabulary(db) {
  const cats = db.prepare(`SELECT c.id, c.slug, c.name_fa, c.name_en, c.parent_id, p.slug AS main FROM categories c LEFT JOIN categories p ON p.id=c.parent_id
    WHERE c.active=1 AND (p.id IS NULL OR p.active=1)`).all();
  const bySlug = new Map(cats.map(c => [c.slug, c])), byId = new Map(cats.map(c => [c.id, c]));
  const terms = []; // {key, kind: 'service'|'category'|'city', prio, ref}
  const add = (text, kind, prio, ref) => { const key = faNorm(text); if (key.length >= 2) terms.push({ key, kind, prio, ref }); };
  for (const s of db.prepare('SELECT id, slug, name_fa, name_en, synonyms_fa, synonyms_en, category_id FROM catalog_services WHERE active=1').all()) {
    const c = byId.get(s.category_id); if (!c) continue;
    const ref = { slug: s.slug, name: s.name_fa, nameEn: s.name_en, category: c.slug, main: c.main || c.slug };
    add(s.name_fa, 'service', 3, ref); add(s.name_en, 'service', 3, ref);
    for (const w of [...split(s.synonyms_fa), ...split(s.synonyms_en)]) add(w, 'service', 2, ref);
  }
  for (const [slug, words] of Object.entries(PLACES)) { const c = bySlug.get(slug); if (c) for (const w of words) add(w, 'category', 2.5, catRefOf(c)); }
  for (const c of cats) { add(c.name_fa, 'category', 1, catRefOf(c)); add(c.name_en, 'category', 1, catRefOf(c)); }
  const cities = db.prepare(`SELECT b.city AS city, COUNT(*) AS n FROM businesses b WHERE ${DISCOVERABLE.join(' AND ')} AND b.city IS NOT NULL AND b.city<>'' GROUP BY b.city`).all();
  for (const r of cities) add(r.city, 'city', 2, { name: r.city });
  return { terms, cities, bySlug };
}

/**
 * Longest matches first over runs of up to MAX_RUN words, so «کاشت ناخن» wins over «ناخن» and «رنگ ریش» over «رنگ».
 * Same span: service name > place word > service synonym > city > category name. Returns the accepted matches and the
 * other services that matched the very same words equally well (an ambiguity worth a question).
 */
function matchWords(words, terms) {
  const index = new Map();
  for (const t of terms) { if (!index.has(t.key)) index.set(t.key, []); index.get(t.key).push(t); }
  const cands = [];
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j <= Math.min(words.length, i + MAX_RUN); j++) {
      const key = faNorm(words.slice(i, j).join('')), last = faNorm(words[j - 1]);
      for (const t of index.get(key) || []) cands.push({ ...t, i, j });
      // An ending on the last word only: «ایمپلنتم», «implants».
      for (let cut = 1; cut <= 4 && cut < last.length; cut++) {
        const stem = key.slice(0, -cut);
        if (stem.length >= 4 && SUFFIX.has(key.slice(-cut))) for (const t of index.get(stem) || []) cands.push({ ...t, i, j, prio: t.prio - 0.1 });
      }
    }
  }
  cands.sort((a, b) => (b.j - b.i) - (a.j - a.i) || b.prio - a.prio);
  const used = new Array(words.length).fill(false), out = [], ties = [];
  for (const c of cands) {
    if (used.slice(c.i, c.j).some(Boolean)) continue;
    for (let k = c.i; k < c.j; k++) used[k] = true;
    out.push(c);
    if (c.kind === 'service') ties.push(...cands.filter(o => o.kind === 'service' && o.i === c.i && o.j === c.j && o.prio === c.prio && o.ref.slug !== c.ref.slug));
  }
  return { out, used, ties };
}

/** POST /api/search/understand {text, lang?, near?}. `near` = the page already knows the visitor's position. */
export function understandSearch(db, body, now = Date.now()) {
  if (!body || typeof body.text !== 'string') throw bad('bad_query', 'text is required');
  const raw = body.text.trim().slice(0, MAX_TEXT);
  if (!raw) throw bad('bad_query', 'text is required');
  const lang = body.lang === 'en' || body.lang === 'fa' ? body.lang : (/[a-z]/i.test(raw) && !/[؀-ۿ]/.test(raw) ? 'en' : 'fa');
  const en = lang === 'en';
  const today = utcMsToLocal(now, TZ).date;

  const t = norm(raw);
  const words = t.split(' ').filter(Boolean).map(w => COLLOQUIAL[w] || w);
  const date = parseDate(t, today) || parseDateEn(t, today);
  const time = parseTime(t) || parseTimeEn(t);
  const near = !!body.near || /نزدیک (من|خودم|اینجا|خونه)|اطراف|دور و ?بر|همین نزدیکی|نزدیکم|نزدیک ?ترین/.test(t) || /\b(near me|nearby|close to me|around me|around here|closest|nearest)\b/.test(t);
  const earliest = /زودترین|اولین (وقت|نوبت|زمان)|هر ?چه زودتر|سریع ?ترین/.test(t) || /\b(asap|earliest|soonest|as soon as possible)\b/.test(t);

  const V = vocabulary(db);
  const { out, used, ties } = matchWords(words, V.terms);
  const svc = out.find(m => m.kind === 'service')?.ref || null;
  const place = out.find(m => m.kind === 'category')?.ref || null;
  const city = out.find(m => m.kind === 'city')?.ref.name || null;
  const rest = words.filter((w, i) => !used[i] && !isStop(w));
  const options = [...new Map([svc, ...ties.map(x => x.ref)].filter(Boolean).map(r => [r.slug, r])).values()];
  const ambiguous = options.length > 1;
  // A place word that does not fit the service («دندان‌پزشک برای مانیکور») is dropped; the service decides.
  const category = place && (!svc || place.slug === svc.main || place.slug === svc.category) ? place : null;
  const shown = category || (svc && catRefOf(V.bySlug.get(svc.main)));

  // Time window for the free-slot hint: «ساعت ۵» = 17:00–18:00, «بعد از ۵» = from 17:00, «عصر» = 15:00–19:00.
  const from = time ? time.from ?? time.at ?? null : null;
  const to = time ? time.to ?? (time.at != null ? time.at + 60 : null) : null;
  const search = {
    // The service's own name finds linked and like-named services; with only a place word, other words are filler.
    q: svc ? svc.name : !category ? rest.join(' ') : '',
    category: !svc && category ? category.slug : '',
    city: city || '',
    date: date || '',
    from: from != null ? hhmm(from) : '',
    to: to != null ? hhmm(Math.min(to, 24 * 60)) : '',
    near,
  };

  let confidence = svc ? 0.9 : category ? 0.7 : rest.length ? 0.4 : 0.2;
  if (svc || category) confidence -= Math.min(0.3, 0.1 * rest.length);
  if (ambiguous) confidence = Math.min(confidence, 0.5);

  const name = r => (en ? r.nameEn : r.name);
  let clarify = null;
  if (ambiguous) {
    clarify = { field: 'service', question: en ? 'Which service do you mean?' : 'منظورتان کدام خدمت است؟',
      options: options.slice(0, 4).map(r => ({ label: name(r), set: { q: r.name } })) };
  } else if (!svc && !category && !rest.length) {
    // Main categories that have businesses first.
    const mains = categoryTree(db, lang).categories.map((c, i) => ({ c, i })).sort((a, b) => (b.c.businessCount > 0) - (a.c.businessCount > 0) || a.i - b.i).map(x => x.c);
    clarify = { field: 'service', question: en ? 'What service are you looking for?' : 'دنبال چه خدمتی هستید؟',
      options: mains.slice(0, 4).map(c => ({ label: c.name, set: { category: c.slug } })) };
  } else if ((svc || category) && !near && !city) {
    const what = svc ? name(svc) : name(category);
    // Only cities that have such a business: the subcategory first, then its main category.
    const keys = svc ? [svc.category, svc.main] : [category.slug];
    let cities = [];
    for (const k of keys) { cities = citiesIn(db, k); if (cities.length) break; }
    const cityOpts = cities.slice(0, 3).map(c => ({ label: c.city, set: { city: c.city } }));
    clarify = { field: 'location', question: en ? `Where should I look for ${what}?` : `کجا دنبال «${what}» بگردم؟`,
      options: [{ label: en ? 'Near me' : 'نزدیک من', set: { near: true } }, ...cityOpts, { label: en ? 'Everywhere' : 'همه‌جا', set: {} }] };
  }

  return {
    lang,
    understood: {
      service: svc && { slug: svc.slug, name: svc.name, nameEn: svc.nameEn },
      category: shown ? { slug: shown.slug, name: en ? shown.nameEn : shown.name } : null,
      city, date, time, near, earliest,
      words: rest,
    },
    confidence: Math.round(Math.max(0.1, confidence) * 100) / 100,
    search,
    clarify,
  };
}
