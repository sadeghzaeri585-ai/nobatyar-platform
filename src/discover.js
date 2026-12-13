// Marketplace discovery: listed businesses near a point or inside the visible map area.
// SQLite has no spatial index, so a lat/lng bounding box narrows the rows and the exact distance is computed here.
// (Blueprint migration path: PostGIS + GiST index once the marketplace grows.)
import { bad } from './errors.js';
import { businessHours, openState } from './profile.js';
import { DISCOVERABLE, categoryFilter, categoryWhere, primaryCategory } from './catalog.js';
import { ratingOf } from './reviews.js';
import { faNorm } from './text.js';

const KM_PER_DEG = 111.32;
const MAX_RESULTS = 50;

/** Great-circle distance in km (haversine). */
export function distanceKm(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLng = (lng2 - lng1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Shared query parsing for /api/discover and /api/search: area (lat/lng+radius or bbox), category key and text. */
export function parseParams(params) {
  const get = k => { const v = params.get(k); return v == null || v === '' ? null : v; };
  const num = k => { const v = get(k); if (v === null) return null; const n = Number(v); if (!Number.isFinite(n)) throw bad('bad_query', `${k} must be a number`); return n; };
  let lat = num('lat'), lng = num('lng');
  if ((lat === null) !== (lng === null) || (lat !== null && (Math.abs(lat) > 90 || Math.abs(lng) > 180))) throw bad('bad_query', 'lat and lng must be given together and be valid');
  // Privacy: the visitor's position is only needed to about 100 m, so finer precision is dropped here (the page also rounds before sending).
  if (lat !== null) { lat = Math.round(lat * 1000) / 1000; lng = Math.round(lng * 1000) / 1000; }
  let bbox = null;
  if (get('bbox')) {
    bbox = get('bbox').split(',').map(Number); // minLng,minLat,maxLng,maxLat
    if (bbox.length !== 4 || bbox.some(n => !Number.isFinite(n)) || bbox[0] > bbox[2] || bbox[1] > bbox[3]) throw bad('bad_query', 'bbox must be minLng,minLat,maxLng,maxLat');
  }
  const radius = Math.min(Math.max(num('radius') ?? 15, 1), 100);
  const category = String(get('category') || '').slice(0, 60); // a category slug or an old code; checked against the DB in discover()
  const q = String(get('q') || '').trim().slice(0, 60);
  return { lat, lng, bbox, radius, category, q };
}

export function discover(db, params, now = Date.now()) {
  const { lat, lng, bbox, radius, category, q } = parseParams(params);
  const center = lat !== null ? { lat, lng } : null;
  // Area filter: the visible map (bbox) wins; otherwise a radius around the given point.
  let box = bbox;
  if (!box && center) {
    const dLat = radius / KM_PER_DEG, dLng = radius / (KM_PER_DEG * Math.max(Math.cos(lat * Math.PI / 180), 0.01));
    box = [lng - dLng, lat - dLat, lng + dLng, lat + dLat];
  }
  const cat = category ? categoryFilter(db, category) : null;
  if (category && !cat) throw bad('bad_query', 'Unknown category');
  const where = [...DISCOVERABLE], args = [];
  if (cat) { const c = categoryWhere(cat); where.push(c.sql); args.push(...c.args); }
  if (box) { where.push('b.lng BETWEEN ? AND ?', 'b.lat BETWEEN ? AND ?'); args.push(box[0], box[2], box[1], box[3]); }
  const nq = faNorm(q);
  if (nq) { // spelling variants (ي/ی, ك/ک, ZWNJ, spaces, digits) compare equal on both sides
    const like = '%' + nq.replace(/[\\%_]/g, m => '\\' + m) + '%';
    where.push(`(fa_norm(b.name) LIKE ? ESCAPE '\\' OR fa_norm(b.city) LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM services s WHERE s.business_id=b.id AND s.active=1 AND fa_norm(s.name) LIKE ? ESCAPE '\\'))`);
    args.push(like, like, like);
  }
  let rows = db.prepare(`SELECT b.id, b.slug, b.name, b.city, b.address, b.category, b.lat, b.lng, b.timezone, b.deposit_percent, b.rating_count, b.rating_sum
      FROM businesses b WHERE ${where.join(' AND ')} LIMIT 500`).all(...args)
    .map(r => ({ ...r, distanceKm: center ? Math.round(distanceKm(lat, lng, r.lat, r.lng) * 10) / 10 : null }));
  if (center && !bbox) rows = rows.filter(r => r.distanceKm <= radius); // box corners are farther than the radius
  rows.sort((a, b) => center ? a.distanceKm - b.distanceKm : a.name.localeCompare(b.name, 'fa'));
  const svcQ = db.prepare('SELECT name, price FROM services WHERE business_id=? AND active=1 ORDER BY price, id');
  const results = rows.slice(0, MAX_RESULTS).map(r => {
    const svcs = svcQ.all(r.id), priced = svcs.filter(s => s.price > 0);
    return {
      slug: r.slug, name: r.name, category: r.category || '', primaryCategory: primaryCategory(db, r.id, r.category), city: r.city || '', address: r.address || '',
      lat: r.lat, lng: r.lng, distanceKm: r.distanceKm,
      minPrice: priced.length ? priced[0].price : 0,
      services: svcs.slice(0, 3).map(s => s.name), serviceCount: svcs.length,
      openNow: openState(businessHours(db, r.id), r.timezone, now),
      rating: ratingOf(r.rating_count, r.rating_sum),
    };
  });
  return { total: rows.length, center, filter: { category: cat && { slug: cat.slug, name: cat.name, main: cat.main } }, results };
}
