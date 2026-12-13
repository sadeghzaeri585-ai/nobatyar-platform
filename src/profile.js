// Public business profile for the customer booking page: opening hours, open-now state, team, policies.
import { bad } from './errors.js';
import { utcMsToLocal, weekdayOf } from './time.js';
import { ratingOf } from './reviews.js';
import { publicImages } from './media.js';

/** Opening hours per weekday (0=Sun..6=Sat) = union of active staff working hours, merged into intervals. */
export function businessHours(db, businessId) {
  const rows = db.prepare(`SELECT wh.weekday, wh.start_min, wh.end_min FROM working_hours wh JOIN staff st ON st.id=wh.staff_id
      WHERE st.business_id=? AND st.active=1 ORDER BY wh.weekday, wh.start_min`).all(businessId);
  const out = Array.from({ length: 7 }, (_, d) => ({ weekday: d, intervals: [] }));
  for (const r of rows) {
    const iv = out[r.weekday].intervals, last = iv.at(-1);
    if (last && r.start_min <= last.end) last.end = Math.max(last.end, r.end_min);
    else iv.push({ start: r.start_min, end: r.end_min });
  }
  return out;
}

/** { open: true, until } while inside an interval; otherwise { open: false, next: { weekday, start, inDays } } or next=null. */
export function openState(hours, tz, nowMs) {
  const { date, time } = utcMsToLocal(nowMs, tz);
  const wd = weekdayOf(date), [h, m] = time.split(':').map(Number), min = h * 60 + m;
  const cur = hours[wd].intervals.find(i => i.start <= min && min < i.end);
  if (cur) return { open: true, until: cur.end };
  for (let k = 0; k < 8; k++) {
    const d = (wd + k) % 7, iv = hours[d].intervals.find(i => k > 0 || i.start > min);
    if (iv) return { open: false, next: { weekday: d, start: iv.start, inDays: k } };
  }
  return { open: false, next: null };
}

export function publicProfile(db, business, { paymentsOn, now = Date.now() }) {
  const hours = businessHours(db, business.id);
  const img = publicImages(db, business.id); // approved photos only
  const staff = db.prepare('SELECT id, name FROM staff WHERE business_id=? AND active=1 ORDER BY id').all(business.id).map(s => ({
    ...s, serviceIds: db.prepare('SELECT service_id FROM staff_services WHERE staff_id=? ORDER BY service_id').all(s.id).map(r => r.service_id),
    photo: img.staff[s.id] || null,
  }));
  return {
    name: business.name, timezone: business.timezone,
    depositPercent: paymentsOn ? business.deposit_percent : 0,
    about: business.about || '', address: business.address || '', city: business.city || '',
    phone: business.phone || '', whatsapp: business.whatsapp || '', category: business.category || '',
    // Coordinates are public only once the owner lists the business (a home-based business must not leak its location).
    lat: business.listed ? business.lat ?? null : null, lng: business.listed ? business.lng ?? null : null,
    rating: ratingOf(business.rating_count ?? 0, business.rating_sum ?? 0),
    cancelCutoffMin: business.cancel_cutoff_min, minNoticeMin: business.min_notice_min, maxDaysAhead: business.max_days_ahead,
    hours, openNow: openState(hours, business.timezone, now), staff,
    cover: img.cover, gallery: img.gallery,
  };
}

/** Marketplace categories (beauty & clinics first). Labels live in the UI. */
export const CATEGORIES = ['hair', 'barber', 'nails', 'skin', 'spa', 'clinic', 'dental'];
const LIMITS = { about: 600, address: 200, city: 60, phone: 20 };
/** Validates the owner-editable profile fields that are present in input; returns the cleaned subset. */
export function cleanProfile(input) {
  const out = {};
  if (input.category !== undefined) {
    const c = String(input.category ?? '').trim();
    if (c && !CATEGORIES.includes(c)) throw bad('bad_profile', 'category is not supported');
    out.category = c;
  }
  if (input.listed !== undefined) {
    if (![true, false, 1, 0].includes(input.listed)) throw bad('bad_profile', 'listed must be true or false');
    out.listed = input.listed ? 1 : 0;
  }
  if (input.lat !== undefined || input.lng !== undefined) {
    const blank = v => v === null || v === '' || v === undefined;
    if (blank(input.lat) && blank(input.lng)) { out.lat = null; out.lng = null; } // clears the location
    else {
      const lat = Number(input.lat), lng = Number(input.lng);
      if (blank(input.lat) || blank(input.lng) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
        throw bad('bad_profile', 'location needs a valid lat and lng');
      out.lat = Math.round(lat * 1e6) / 1e6; out.lng = Math.round(lng * 1e6) / 1e6;
    }
  }
  for (const [k, max] of Object.entries(LIMITS)) {
    if (input[k] === undefined) continue;
    let v = String(input[k] ?? '').trim();
    if (k === 'phone') v = v.replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    if (v.length > max) throw bad('bad_profile', `${k} must be at most ${max} characters`);
    if (k === 'phone' && v && !/^[+\d][\d\s-]{4,19}$/.test(v)) throw bad('bad_profile', 'phone has invalid characters');
    out[k] = v;
  }
  return out;
}
