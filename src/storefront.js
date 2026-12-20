// Public storefront (V1): one mobile-first page per business at /s/<slug>, built from the same tables as the booking page.
// Draft businesses have no public page. The page carries Open Graph tags so a link shared in WhatsApp or Telegram shows
// the business name, a short description and its approved cover photo.
import { conflict } from './errors.js';
import { snapshot } from './builder/ops.js';
import { publicImages } from './media.js';
import { listProducts } from './products.js';

export const LIMITED_AT = 5; // under this many units a product shows "limited", never the exact count

export const storefrontUrl = (baseUrl, slug) => `${baseUrl.replace(/\/$/, '')}/s/${slug}`;

/** For the owner: settings, status, the public link and ready-made share links. */
export function ownerStorefront(db, businessId, baseUrl) {
  const s = snapshot(db, businessId);
  const url = storefrontUrl(baseUrl, s.slug), text = `${s.profile.name} — ${url}`;
  return {
    ...s, url, live: s.status === 'live',
    share: {
      whatsapp: `https://wa.me/?text=${encodeURIComponent(text)}`,
      telegram: `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(s.profile.name)}`,
      text,
    },
  };
}

/** Publishing needs something a customer can use: a bookable service or a product on sale. */
export function publish(db, businessId, now = Date.now()) {
  const s = snapshot(db, businessId);
  const bookable = s.modules.includes('booking') && s.services.length && s.staff.some(st => st.services.length && st.hours.length);
  const sellable = s.modules.includes('products') && s.products.length;
  if (!bookable && !sellable) throw conflict('nothing_to_publish', 'Add at least one bookable service (with working hours) or one product before publishing');
  db.prepare("UPDATE businesses SET status='live', published_ms=COALESCE(published_ms, ?) WHERE id=?").run(now, businessId);
  return { status: 'live' };
}
/** Taking the page offline also takes it out of search; the owner lists it again after publishing. */
export function unpublish(db, businessId) {
  db.prepare("UPDATE businesses SET status='draft', listed=0 WHERE id=?").run(businessId);
  return { status: 'draft' };
}

/** What a customer sees. business comes from getBusiness(), which already refuses drafts. */
export function publicStorefront(db, business) {
  const s = snapshot(db, business.id);
  const img = publicImages(db, business.id);
  const products = s.modules.includes('products') ? listProducts(db, business.id, { status: 'active' }).map(p => ({
    id: p.id, title: p.title, description: p.description || '',
    variants: p.variants.filter(v => v.active).map(v => ({ id: v.id, label: v.label, price: v.price,
      stock: !v.trackStock ? 'available' : v.available <= 0 ? 'out' : v.available < LIMITED_AT ? 'limited' : 'available' })),
  })).filter(p => p.variants.length) : [];
  return {
    slug: business.slug, model: s.model, modules: s.modules, theme: s.theme.colors,
    profile: { ...s.profile, cover: img.cover },
    services: s.modules.includes('booking') ? s.services : [],
    products,
    bookUrl: s.modules.includes('booking') && s.services.length ? `/book/${business.slug}` : null,
    ordering: s.modules.includes('cart') && products.length ? s.shop : null, // pickup / delivery / fee; null = no online orders
    whatsappUrl: business.whatsapp ? `https://wa.me/${String(business.whatsapp).replace(/\D/g, '')}` : null,
  };
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Fills the <!--OG--> marker of store.html with escaped Open Graph tags. */
export function storefrontHead(data, baseUrl) {
  const url = storefrontUrl(baseUrl, data.slug), base = baseUrl.replace(/\/$/, '');
  const what = data.services.length ? data.services.slice(0, 4).map(x => x.name).join('، ') : data.products.slice(0, 4).map(x => x.title).join('، ');
  const desc = (data.profile.about || [what, data.profile.city].filter(Boolean).join(' — ')).slice(0, 200);
  const tags = [
    `<title>${esc(data.profile.name)}</title>`,
    `<meta name="description" content="${esc(desc)}">`,
    `<meta property="og:type" content="website">`, `<meta property="og:title" content="${esc(data.profile.name)}">`,
    `<meta property="og:description" content="${esc(desc)}">`, `<meta property="og:url" content="${esc(url)}">`,
    `<meta property="og:locale" content="fa_IR">`, `<link rel="canonical" href="${esc(url)}">`,
    `<meta name="twitter:card" content="${data.profile.cover ? 'summary_large_image' : 'summary'}">`,
  ];
  if (data.profile.cover) tags.push(`<meta property="og:image" content="${esc(base + data.profile.cover.src)}">`);
  if (data.theme?.primary) tags.push(`<meta name="theme-color" content="${esc(data.theme.primary)}">`);
  return tags.join('\n');
}
