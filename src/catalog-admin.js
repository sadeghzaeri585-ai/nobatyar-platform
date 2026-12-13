// Taxonomy management for Nobatyar moderators (/api/platform/catalog/*, platform admin login required).
// Phase 3 of «کشف خدمات و جست‌وجوی هوشمند». Nothing is ever deleted: a category or catalog service is switched off instead,
// so business links and old URLs never point at a missing row. Slugs and the parent of a category never change after creation.
import { AppError, bad, notFound } from './errors.js';

/** Icon names the homepage knows how to draw (main categories only). */
export const ICONS = ['scissors', 'stethoscope', 'tooth', 'lotus', 'physio', 'dumbbell', 'paw', 'briefcase', 'dots'];
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const slugOf = v => {
  const s = String(v ?? '').trim();
  if (!SLUG.test(s) || s.length > 60) throw bad('bad_catalog', 'slug must be lowercase latin letters and digits joined by dashes (max 60)');
  return s;
};
const nameOf = (v, k) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (s.length < 2 || s.length > 80) throw bad('bad_catalog', `${k} must be 2-80 characters`);
  return s;
};
const synonymsOf = v => {
  const list = [...new Set((Array.isArray(v) ? v : String(v ?? '').split('|')).map(x => String(x).trim().replace(/\s+/g, ' ')).filter(Boolean))];
  if (list.length > 30 || list.some(x => x.length > 60 || x.includes('|'))) throw bad('bad_catalog', 'synonyms: at most 30, each up to 60 characters');
  return list.join('|');
};
const flagOf = (v, k) => { if (![true, false, 0, 1].includes(v)) throw bad('bad_catalog', `${k} must be true or false`); return v ? 1 : 0; };
const orderOf = v => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 100000) throw bad('bad_catalog', 'sortOrder must be a whole number'); return n; };
const iconOf = v => { if (!ICONS.includes(v)) throw bad('bad_catalog', 'Unknown icon'); return v; };
const taken = (db, table, slug) => {
  if (db.prepare(`SELECT 1 FROM ${table} WHERE slug=?`).get(slug)) throw new AppError(409, 'slug_taken', 'This slug is already used'); // table: fixed name from code
};
const split = s => (s ? s.split('|') : []);

const catRow = (db, slug) => db.prepare('SELECT * FROM categories WHERE slug=?').get(slug);
const catView = c => ({
  slug: c.slug, nameFa: c.name_fa, nameEn: c.name_en, icon: c.icon, regulated: !!c.regulated, active: !!c.active,
  sortOrder: c.sort_order, legacyCode: c.legacy_code,
});
const svcView = (s, categorySlug) => ({
  id: s.id, slug: s.slug, category: categorySlug, nameFa: s.name_fa, nameEn: s.name_en,
  synonymsFa: split(s.synonyms_fa), synonymsEn: split(s.synonyms_en), active: !!s.active, sortOrder: s.sort_order,
});

/** Whole taxonomy including switched-off rows, with how many businesses and business services use each. */
export function catalogAdminTree(db) {
  const cats = db.prepare('SELECT * FROM categories ORDER BY sort_order, id').all();
  const svcs = db.prepare('SELECT * FROM catalog_services ORDER BY sort_order, id').all();
  const bizN = new Map(db.prepare('SELECT category_id id, COUNT(*) n FROM business_categories GROUP BY category_id').all().map(r => [r.id, r.n]));
  const useN = new Map(db.prepare('SELECT catalog_service_id id, COUNT(*) n FROM services WHERE catalog_service_id IS NOT NULL GROUP BY catalog_service_id').all().map(r => [r.id, r.n]));
  const sub = c => ({
    ...catView(c), businesses: bizN.get(c.id) || 0,
    services: svcs.filter(s => s.category_id === c.id).map(s => ({ ...svcView(s, c.slug), linkedServices: useN.get(s.id) || 0 })),
  });
  return {
    icons: ICONS,
    categories: cats.filter(c => c.parent_id == null).map(m => ({
      ...catView(m), businesses: bizN.get(m.id) || 0, children: cats.filter(c => c.parent_id === m.id).map(sub),
    })),
  };
}

/**
 * Creates (slug '') or updates a category.
 * Create: {slug, nameFa, nameEn, parent?, icon? (main only), regulated?, sortOrder?}. Without parent it is a main category.
 * Update: any of {nameFa, nameEn, icon (main only), regulated, active, sortOrder}.
 */
export function saveCategory(db, slug, input) {
  if (!slug) {
    const s = slugOf(input.slug);
    taken(db, 'categories', s);
    let parent = null;
    if (input.parent) {
      parent = catRow(db, String(input.parent));
      if (!parent || parent.parent_id != null) throw bad('bad_catalog', 'parent must be a main category');
    }
    if (parent && input.icon != null) throw bad('bad_catalog', 'Only main categories have an icon');
    const icon = parent ? null : iconOf(input.icon ?? 'dots');
    const regulated = input.regulated === undefined ? (parent?.regulated ?? 0) : flagOf(input.regulated, 'regulated');
    const sort = input.sortOrder === undefined
      ? (db.prepare('SELECT MAX(sort_order) m FROM categories WHERE parent_id IS ?').get(parent?.id ?? null).m ?? 0) + 10
      : orderOf(input.sortOrder);
    db.prepare('INSERT INTO categories(parent_id, slug, name_fa, name_en, icon, regulated, sort_order) VALUES(?,?,?,?,?,?,?)')
      .run(parent?.id ?? null, s, nameOf(input.nameFa, 'nameFa'), nameOf(input.nameEn, 'nameEn'), icon, regulated, sort);
    return catView(catRow(db, s));
  }
  const c = catRow(db, slug);
  if (!c) throw notFound('category_not_found', 'Category not found');
  const set = {};
  if (input.nameFa !== undefined) set.name_fa = nameOf(input.nameFa, 'nameFa');
  if (input.nameEn !== undefined) set.name_en = nameOf(input.nameEn, 'nameEn');
  if (input.icon !== undefined) { if (c.parent_id != null) throw bad('bad_catalog', 'Only main categories have an icon'); set.icon = iconOf(input.icon); }
  if (input.regulated !== undefined) set.regulated = flagOf(input.regulated, 'regulated');
  if (input.active !== undefined) set.active = flagOf(input.active, 'active');
  if (input.sortOrder !== undefined) set.sort_order = orderOf(input.sortOrder);
  if (!Object.keys(set).length) throw bad('bad_catalog', 'Nothing to save');
  db.prepare(`UPDATE categories SET ${Object.keys(set).map(k => k + '=?').join(',')} WHERE id=?`).run(...Object.values(set), c.id); // keys: fixed allowlist above
  return catView(catRow(db, slug));
}

/** A subcategory row (catalog services live under subcategories only), or a 400. */
function subOf(db, slug) {
  const c = catRow(db, String(slug ?? ''));
  if (!c || c.parent_id == null) throw bad('bad_catalog', 'category must be a subcategory');
  return c;
}

/**
 * Creates (slug '') or updates a catalog service.
 * Create: {slug, category, nameFa, nameEn, synonymsFa?, synonymsEn?, sortOrder?}.
 * Update: any of {nameFa, nameEn, synonymsFa, synonymsEn, active, sortOrder, category (move to another subcategory)}.
 * Synonyms: a list or a '|'-separated string.
 */
export function saveCatalogService(db, slug, input) {
  const get = s => db.prepare('SELECT s.*, c.slug cslug FROM catalog_services s JOIN categories c ON c.id=s.category_id WHERE s.slug=?').get(s);
  if (!slug) {
    const s = slugOf(input.slug);
    taken(db, 'catalog_services', s);
    const cat = subOf(db, input.category);
    const sort = input.sortOrder === undefined
      ? (db.prepare('SELECT MAX(sort_order) m FROM catalog_services WHERE category_id=?').get(cat.id).m ?? 0) + 10
      : orderOf(input.sortOrder);
    db.prepare('INSERT INTO catalog_services(category_id, slug, name_fa, name_en, synonyms_fa, synonyms_en, sort_order) VALUES(?,?,?,?,?,?,?)')
      .run(cat.id, s, nameOf(input.nameFa, 'nameFa'), nameOf(input.nameEn, 'nameEn'), synonymsOf(input.synonymsFa), synonymsOf(input.synonymsEn), sort);
    const r = get(s);
    return svcView(r, r.cslug);
  }
  const cur = get(slug);
  if (!cur) throw notFound('catalog_service_not_found', 'Catalog service not found');
  const set = {};
  if (input.nameFa !== undefined) set.name_fa = nameOf(input.nameFa, 'nameFa');
  if (input.nameEn !== undefined) set.name_en = nameOf(input.nameEn, 'nameEn');
  if (input.synonymsFa !== undefined) set.synonyms_fa = synonymsOf(input.synonymsFa);
  if (input.synonymsEn !== undefined) set.synonyms_en = synonymsOf(input.synonymsEn);
  if (input.active !== undefined) set.active = flagOf(input.active, 'active');
  if (input.sortOrder !== undefined) set.sort_order = orderOf(input.sortOrder);
  if (input.category !== undefined) set.category_id = subOf(db, input.category).id;
  if (!Object.keys(set).length) throw bad('bad_catalog', 'Nothing to save');
  db.prepare(`UPDATE catalog_services SET ${Object.keys(set).map(k => k + '=?').join(',')} WHERE id=?`).run(...Object.values(set), cur.id); // keys: fixed allowlist above
  const r = get(slug);
  return svcView(r, r.cslug);
}
