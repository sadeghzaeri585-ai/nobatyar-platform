// Marketplace taxonomy: main categories → subcategories → catalog services (data in the DB, never in page code).
// Phase 1 of «کشف خدمات و جست‌وجوی هوشمند»: tables, starting data, the link from the old businesses.category codes,
// and a public read API. Booking, payment and auth code do not use any of this.
import { CATALOG } from './catalog-seed.js';

export const LANGS = ['fa', 'en'];

/** Inserts the starting taxonomy. Existing rows (matched by slug) are left untouched, so admin edits survive restarts. */
export function seedCatalog(db, catalog = CATALOG) {
  const insCat = db.prepare(`INSERT OR IGNORE INTO categories(parent_id, slug, name_fa, name_en, icon, regulated, legacy_code, sort_order)
    VALUES(?,?,?,?,?,?,?,?)`);
  const insSvc = db.prepare(`INSERT OR IGNORE INTO catalog_services(category_id, slug, name_fa, name_en, synonyms_fa, synonyms_en, sort_order)
    VALUES(?,?,?,?,?,?,?)`);
  const idOf = db.prepare('SELECT id FROM categories WHERE slug=?');
  catalog.forEach(([slug, fa, en, icon, regulated, subs], i) => {
    insCat.run(null, slug, fa, en, icon, regulated, null, (i + 1) * 10);
    const mainId = idOf.get(slug).id;
    subs.forEach(([sslug, sfa, sen, legacy, sreg, services], j) => {
      insCat.run(mainId, sslug, sfa, sen, null, sreg ?? regulated, legacy, (j + 1) * 10);
      const subId = idOf.get(sslug).id;
      services.forEach(([vslug, vfa, ven, synFa, synEn], k) => insSvc.run(subId, vslug, vfa, ven, synFa, synEn, (k + 1) * 10));
    });
  });
}

/** Category id for an old businesses.category code ('hair', 'dental', …), or null. */
export function categoryForLegacy(db, code) {
  return code ? db.prepare('SELECT id FROM categories WHERE legacy_code=?').get(code)?.id ?? null : null;
}

/**
 * One-time link for businesses that existed before the taxonomy: their old code becomes their primary category.
 * Only businesses without any category row are touched, so running it on every start changes nothing after the first time.
 */
export function backfillBusinessCategories(db) {
  db.prepare(`INSERT OR IGNORE INTO business_categories(business_id, category_id, is_primary)
    SELECT b.id, c.id, 1 FROM businesses b JOIN categories c ON c.legacy_code=b.category
    WHERE b.category IS NOT NULL AND b.category<>'' AND NOT EXISTS(SELECT 1 FROM business_categories x WHERE x.business_id=b.id)`).run();
}

/**
 * Keeps the primary category in step when the panel saves the old category code (transition period: both are written).
 * Call inside the same transaction as the businesses update. Only that business's primary row changes.
 */
export function syncLegacyCategory(db, businessId, code) {
  db.prepare('DELETE FROM business_categories WHERE business_id=? AND is_primary=1').run(businessId);
  const id = categoryForLegacy(db, code);
  if (id) db.prepare(`INSERT INTO business_categories(business_id, category_id, is_primary) VALUES(?,?,1)
    ON CONFLICT(business_id, category_id) DO UPDATE SET is_primary=1`).run(businessId, id);
}

/** A business shows up in discovery only when it is listed, has a map position and at least one active service. (`b` = businesses) */
export const DISCOVERABLE = ['b.listed=1', 'b.lat IS NOT NULL', 'b.lng IS NOT NULL', 'EXISTS(SELECT 1 FROM services s WHERE s.business_id=b.id AND s.active=1)'];
// Transition fallback: a business with no category rows yet (inserted outside the panel) still counts under its old code.
const NO_ROWS = 'NOT EXISTS(SELECT 1 FROM business_categories x WHERE x.business_id=b.id)';

/**
 * Resolves the discovery category filter. Accepts a category slug (main or sub) or an old code ('hair', …); a slug wins
 * over an old code with the same spelling ('dental' = the whole dental main category). Inactive or unknown → null.
 * A main category covers its active subcategories.
 */
export function categoryFilter(db, key) {
  const c = db.prepare(`SELECT c.id, c.slug, c.name_fa, c.parent_id, p.slug main FROM categories c LEFT JOIN categories p ON p.id=c.parent_id
    WHERE (c.slug=? OR c.legacy_code=?) AND c.active=1 AND (p.id IS NULL OR p.active=1) ORDER BY c.slug=? DESC LIMIT 1`).get(key, key, key);
  if (!c) return null;
  const rows = db.prepare('SELECT id, legacy_code FROM categories WHERE id=? OR (parent_id=? AND active=1)').all(c.id, c.parent_id == null ? c.id : -1);
  return { slug: c.slug, name: c.name_fa, main: c.main || c.slug, ids: rows.map(r => r.id), legacy: rows.map(r => r.legacy_code).filter(Boolean) };
}

/** SQL condition (on `b`) and its arguments for a resolved categoryFilter(). */
export function categoryWhere(f) {
  const ph = a => a.map(() => '?').join(',');
  let sql = `EXISTS(SELECT 1 FROM business_categories bc WHERE bc.business_id=b.id AND bc.category_id IN (${ph(f.ids)}))`;
  if (f.legacy.length) sql = `(${sql} OR (b.category IN (${ph(f.legacy)}) AND ${NO_ROWS}))`;
  return { sql, args: [...f.ids, ...f.legacy] };
}

/** The business's primary category for display ({slug, name, main}), or null. */
export function primaryCategory(db, businessId, legacyCode) {
  const sel = `SELECT c.slug, c.name_fa name, COALESCE(p.slug, c.slug) main FROM categories c LEFT JOIN categories p ON p.id=c.parent_id`;
  const r = db.prepare(`${sel} JOIN business_categories bc ON bc.category_id=c.id WHERE bc.business_id=? AND bc.is_primary=1`).get(businessId)
    ?? (legacyCode && !db.prepare('SELECT 1 FROM business_categories WHERE business_id=?').get(businessId)
      ? db.prepare(`${sel} WHERE c.legacy_code=?`).get(legacyCode) : null);
  return r ? { slug: r.slug, name: r.name, main: r.main } : null;
}

/**
 * Public tree of active categories (an inactive main category hides its subcategories too), in display order.
 * businessCount = discoverable businesses in that category (a main category counts each business once across its children).
 */
export function categoryTree(db, lang = 'fa') {
  const l = LANGS.includes(lang) ? lang : 'fa';
  const rows = db.prepare(`SELECT c.id, c.parent_id, c.slug, c.name_fa, c.name_en, c.icon, c.regulated,
      (SELECT COUNT(*) FROM catalog_services s WHERE s.category_id=c.id AND s.active=1) services
    FROM categories c WHERE c.active=1 ORDER BY c.sort_order, c.id`).all();
  const members = new Map(); // category id -> Set of business ids
  for (const { cid, bid } of db.prepare(`SELECT bc.category_id cid, b.id bid FROM business_categories bc JOIN businesses b ON b.id=bc.business_id WHERE ${DISCOVERABLE.join(' AND ')}
      UNION SELECT c.id, b.id FROM businesses b JOIN categories c ON c.legacy_code=b.category WHERE ${DISCOVERABLE.join(' AND ')} AND ${NO_ROWS}`).all()) {
    if (!members.has(cid)) members.set(cid, new Set());
    members.get(cid).add(bid);
  }
  const node = r => ({ slug: r.slug, name: l === 'en' ? r.name_en : r.name_fa, icon: r.icon || null, image: null, regulated: !!r.regulated });
  return {
    lang: l,
    categories: rows.filter(r => r.parent_id == null).map(m => {
      const kids = rows.filter(r => r.parent_id === m.id), all = new Set(members.get(m.id));
      for (const k of kids) for (const b of members.get(k.id) || []) all.add(b);
      return {
        ...node(m), businessCount: all.size,
        children: kids.map(r => ({ ...node(r), serviceCount: r.services, businessCount: members.get(r.id)?.size || 0 })),
      };
    }),
  };
}
