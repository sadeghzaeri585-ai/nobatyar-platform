// Search v2 (phase 4 of «کشف خدمات و جست‌وجوی هوشمند»): text → catalog services through names and synonyms,
// then a transparent score per business (relevance, distance, a real free slot soon, Bayesian rating, listed price).
// Read-only: free slots come from the booking engine's getAvailability(); nothing here writes or books.
// /api/discover stays as it was; this is a separate endpoint the homepage now uses.
import { bad } from './errors.js';
import { faNorm } from './text.js';
import { isDate, utcMsToLocal } from './time.js';
import { DISCOVERABLE, categoryFilter, categoryWhere, primaryCategory } from './catalog.js';
import { distanceKm, parseParams } from './discover.js';
import { businessHours, openState } from './profile.js';
import { ratingOf } from './reviews.js';
import { getAvailability } from './availability.js';
import { coverOf } from './media.js';

/** Weights of the score parts (each part is 0..1). A part that does not apply (no location → no distance) is left out and the rest re-weighted. */
export const WEIGHTS = { relevance: 0.45, distance: 0.2, availability: 0.15, rating: 0.15, price: 0.05 };
export const SORTS = ['relevance', 'distance', 'price', 'rating'];
const PRIOR = { mean: 4, weight: 5 };   // Bayesian rating: a new business with one 5-star review does not jump over an established one
const SLOT_DAYS = 3;                    // "soon" = the asked day (or today) and the next 3 days
const SLOT_CHECKS = 30;                 // free slots are looked up for the best 30 candidates only (cost cap)
const SLOT_TTL_MS = 60_000;             // per-process cache; a booking shows up within a minute at most
const PAGE_SIZE = 20, MAX_PAGE_SIZE = 50, MAX_CANDIDATES = 1000;

const split = s => (s ? s.split('|') : []);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/**
 * Catalog services that match the text, best first. Exact name 1, exact synonym 0.8, partial 0.5
 * (partial = the text is inside a name/synonym, or a name/synonym of 3+ letters is inside the text).
 */
export function matchCatalog(db, q) {
  const nq = faNorm(q);
  if (nq.length < 2) return [];
  const rows = db.prepare(`SELECT s.id, s.slug, s.name_fa, s.name_en, s.synonyms_fa, s.synonyms_en FROM catalog_services s
    JOIN categories c ON c.id=s.category_id LEFT JOIN categories p ON p.id=c.parent_id
    WHERE s.active=1 AND c.active=1 AND (p.id IS NULL OR p.active=1)`).all();
  const out = [];
  for (const r of rows) {
    const names = [r.name_fa, r.name_en].map(faNorm), syns = [...split(r.synonyms_fa), ...split(r.synonyms_en)].map(faNorm).filter(Boolean);
    const terms = [...names, ...syns];
    const score = names.includes(nq) ? 1 : syns.includes(nq) ? 0.8
      : terms.some(t => (nq.length >= 3 && t.includes(nq)) || (t.length >= 3 && nq.includes(t))) ? 0.5 : 0;
    if (score) out.push({ id: r.id, slug: r.slug, name: r.name_fa, score, terms: terms.filter(t => t.length >= 3) });
  }
  out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'fa'));
  // With a name or synonym match, partial ones are noise («کاشت دندان» must not bring «کاشت ناخن» through the shared word «کاشت»).
  return out[0]?.score >= 0.8 ? out.filter(m => m.score >= 0.8) : out;
}

/** How well one business service answers the text (0..1), using its catalog link first, then its own name. */
function serviceRelevance(s, nq, matched) {
  const linked = s.catalog_service_id != null && matched.find(m => m.id === s.catalog_service_id);
  const own = faNorm(s.name);
  let r = linked ? linked.score : 0;
  if (own === nq) r = Math.max(r, 1);
  else if (nq.length >= 2 && own.includes(nq)) r = Math.max(r, 0.5);
  // Unlinked, but its name contains a catalog name/synonym («ایمپلنت» ⊂ «ایمپلنت فک بالا»). Not the reverse: a short name
  // like «کوتاهی» inside the synonym «کوتاهی مردانه» would pull a women's salon into «اصلاح».
  // Terms under 4 letters («رنگ») are too generic for this («رنگ ریش» is not «رنگ مو»).
  for (const m of matched) if (m.terms.some(t => t.length >= 4 && own.includes(t))) r = Math.max(r, 0.7 * m.score);
  return Math.round(r * 1000) / 1000;
}

const slotCache = new WeakMap(); // db -> Map(key -> {at, value})
/** First free slot for this service from `from` over SLOT_DAYS more days: {date, time, inDays} or null. Read-only, cached briefly. */
function nextSlot(db, business, service, from, today, now, win = null) {
  if (!slotCache.has(db)) slotCache.set(db, new Map());
  const cache = slotCache.get(db), key = `${business.id}|${service.id}|${from}|${win ? win.join('-') : ''}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < SLOT_TTL_MS) return hit.value;
  const inWin = s => { if (!win) return true; const m = Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3)); return m >= win[0] && m < win[1]; };
  let value = null;
  for (let i = 0; i <= SLOT_DAYS && !value; i++) {
    const d = addDays(from, i), first = getAvailability(db, business, service, d, null, now).find(inWin);
    if (first) value = { date: d, time: first.time, inDays: Math.round((Date.parse(d) - Date.parse(today)) / 86400000) };
  }
  if (cache.size > 5000) cache.clear();
  cache.set(key, { at: now, value });
  return value;
}

function parseSearch(params) {
  const base = parseParams(params);
  const sort = params.get('sort') || 'relevance';
  if (!SORTS.includes(sort)) throw bad('bad_query', 'Unknown sort');
  const date = params.get('date') || null;
  if (date && !isDate(date)) throw bad('bad_query', 'date must be YYYY-MM-DD');
  const int = (k, d, min, max) => { const v = params.get(k); if (v == null || v === '') return d; const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw bad('bad_query', `${k} must be a whole number from ${min} to ${max}`); return n; };
  // Time window for the free-slot hint (HH:MM, local time of the business): from=17:00, to=19:00.
  const clock = (k, d) => { const v = params.get(k); if (v == null || v === '') return d; const m = /^(\d{2}):(\d{2})$/.exec(v); const n = m && Number(m[1]) * 60 + Number(m[2]); if (!m || Number(m[2]) > 59 || n > 1440) throw bad('bad_query', `${k} must be HH:MM`); return n; };
  const win = [clock('from', 0), clock('to', 1440)];
  if (win[1] <= win[0]) throw bad('bad_query', 'to must be after from');
  const city = String(params.get('city') || '').trim().slice(0, 60);
  return { ...base, sort, date, city, win: win[0] === 0 && win[1] === 1440 ? null : win,
    page: int('page', 1, 1, 100), pageSize: int('pageSize', PAGE_SIZE, 1, MAX_PAGE_SIZE), explain: params.get('explain') === '1' };
}

/** GET /api/search. Result: {total, page, pageSize, center, filter, query, results, sponsored: []}. Ads, if ever added, never enter results. */
export function search(db, params, now = Date.now()) {
  const { lat, lng, bbox, radius, category, q, sort, date, city, win, page, pageSize, explain } = parseSearch(params);
  const center = lat !== null ? { lat, lng } : null;
  const cat = category ? categoryFilter(db, category) : null;
  if (category && !cat) throw bad('bad_query', 'Unknown category');
  const nq = faNorm(q), matched = matchCatalog(db, q);

  // Stage 1: filter (listed, located, has an active service; category; area). Text filtering happens in stage 2.
  let box = bbox;
  if (!box && center) {
    const dLat = radius / 111.32, dLng = radius / (111.32 * Math.max(Math.cos(lat * Math.PI / 180), 0.01));
    box = [lng - dLng, lat - dLat, lng + dLng, lat + dLat];
  }
  const where = [...DISCOVERABLE], args = [];
  if (cat) { const c = categoryWhere(cat); where.push(c.sql); args.push(...c.args); }
  if (box) { where.push('b.lng BETWEEN ? AND ?', 'b.lat BETWEEN ? AND ?'); args.push(box[0], box[2], box[1], box[3]); }
  if (city) { where.push('fa_norm(b.city) = ?'); args.push(faNorm(city)); } // «لامرد» = «لامِرد» = «لامرد »
  const svcQ = db.prepare('SELECT id, name, price, duration_min, catalog_service_id FROM services WHERE business_id=? AND active=1 ORDER BY price, id');
  let rows = db.prepare(`SELECT b.* FROM businesses b WHERE ${where.join(' AND ')} LIMIT ${MAX_CANDIDATES}`).all(...args).map(b => {
    const km = center ? Math.round(distanceKm(lat, lng, b.lat, b.lng) * 10) / 10 : null;
    const svcs = svcQ.all(b.id).map(s => ({ ...s, rel: nq ? serviceRelevance(s, nq, matched) : 0 }));
    let rel = 1, hits = [];
    if (nq) {
      hits = svcs.filter(s => s.rel > 0).sort((x, y) => y.rel - x.rel || x.price - y.price);
      rel = hits[0]?.rel || 0;
      if (faNorm(b.name).includes(nq)) rel = Math.max(rel, 0.6);
      if (b.city && faNorm(b.city).includes(nq)) rel = Math.max(rel, 0.4);
    }
    const best = hits[0] || svcs.find(s => s.price > 0) || svcs[0];
    const parts = {
      relevance: rel,
      distance: center ? 1 / (1 + km / 3) : null,
      availability: 0,
      rating: (PRIOR.mean * PRIOR.weight + b.rating_sum) / (PRIOR.weight + b.rating_count) / 5,
      price: best && best.price > 0 ? 1 : 0,
    };
    return { b, km, svcs, hits, best, parts };
  });
  if (center && !bbox) rows = rows.filter(r => r.km <= radius);
  if (nq) rows = rows.filter(r => r.parts.relevance > 0);

  // Stage 2: score. Free slots are looked up for the best SLOT_CHECKS candidates only.
  const score = p => { let s = 0, w = 0; for (const [k, wt] of Object.entries(WEIGHTS)) if (p[k] != null) { s += wt * p[k]; w += wt; } return w ? s / w : 0; };
  rows.sort((x, y) => score(y.parts) - score(x.parts));
  rows.forEach((r, i) => {
    r.slot = null;
    if (i >= SLOT_CHECKS || !r.best) return;
    const today = utcMsToLocal(now, r.b.timezone).date, from = date && date > today ? date : today;
    r.slot = nextSlot(db, r.b, r.best, from, today, now, win);
    r.parts.availability = !r.slot ? 0 : r.slot.date === from ? 1 : 0.5;
  });
  for (const r of rows) r.score = Math.round(score(r.parts) * 1000) / 1000;
  const minPrice = r => (r.hits.length ? r.hits : r.svcs).filter(s => s.price > 0).reduce((m, s) => Math.min(m, s.price), Infinity);
  const byName = (x, y) => x.b.name.localeCompare(y.b.name, 'fa');
  const order = {
    relevance: (x, y) => y.score - x.score || (x.km ?? 0) - (y.km ?? 0) || byName(x, y),
    distance: (x, y) => (center ? x.km - y.km : 0) || y.score - x.score || byName(x, y),
    price: (x, y) => minPrice(x) - minPrice(y) || y.score - x.score || byName(x, y),
    rating: (x, y) => y.parts.rating - x.parts.rating || y.score - x.score || byName(x, y),
  }[sort];
  rows.sort(order);

  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
  return {
    total: rows.length, page, pageSize, center,
    filter: { category: cat && { slug: cat.slug, name: cat.name, main: cat.main }, city: city || null },
    query: { q, matched: matched.slice(0, 5).map(m => ({ slug: m.slug, name: m.name })) },
    results: pageRows.map(({ b, km, svcs, hits, slot, parts, score: sc }) => {
      const priced = svcs.filter(s => s.price > 0);
      return {
        slug: b.slug, name: b.name, category: b.category || '', primaryCategory: primaryCategory(db, b.id, b.category),
        city: b.city || '', address: b.address || '', lat: b.lat, lng: b.lng, distanceKm: km,
        minPrice: priced.length ? priced[0].price : 0,
        services: svcs.slice(0, 3).map(s => s.name), serviceCount: svcs.length,
        matchedServices: hits.slice(0, 3).map(s => ({ name: s.name, price: s.price, durationMin: s.duration_min })),
        nextSlot: slot,
        cover: coverOf(db, b.id), // approved cover photo or null (the card then keeps its letter-and-colour design)
        openNow: openState(businessHours(db, b.id), b.timezone, now),
        rating: ratingOf(b.rating_count, b.rating_sum),
        ...(explain ? { explain: { score: sc, parts } } : {}),
      };
    }),
    sponsored: [],
  };
}
