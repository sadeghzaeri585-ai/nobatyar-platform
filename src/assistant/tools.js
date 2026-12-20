// Controlled tools for the customer assistant. Each one wraps existing engine code (search, availability, bookings);
// the assistant never runs its own SQL against bookings or payments, and every write goes through a confirmation.
import { logEvent as logAgentEvent } from '../agents/audit.js';
import { createHash, randomBytes } from 'node:crypto';
import { search } from '../search.js';
import { getAvailability } from '../availability.js';
import { getBooking } from '../booking.js';
import { businessHours, openState } from '../profile.js';
import { utcMsToLocal } from '../time.js';
import { addDays, norm } from './nlu.js';

const sha = s => createHash('sha256').update(s).digest('hex');
export const CONFIRM_TTL_MS = 5 * 60_000;
const MAX_SCAN_DAYS = 14;

// ---------- Persian formatting ----------
export const faNum = n => String(n).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
export const toman = n => new Intl.NumberFormat('fa-IR').format(n) + ' تومان';
export const WEEKDAY_FA = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه', 'شنبه'];
const FA_DATE = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
export const hhmm = min => faNum(`${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`);
export function dayLabel(date, today) {
  const k = Math.round((Date.parse(date) - Date.parse(today)) / 86400000), base = FA_DATE.format(new Date(date + 'T12:00:00Z'));
  return k === 0 ? `امروز (${base})` : k === 1 ? `فردا (${base})` : k === 2 ? `پس‌فردا (${base})` : base;
}
export function whenLabel(ms, tz, now) {
  const { date, time } = utcMsToLocal(ms, tz), [h, m] = time.split(':').map(Number);
  return `${dayLabel(date, utcMsToLocal(now, tz).date)} ساعت ${hhmm(h * 60 + m)}`;
}
export const maskPhone = p => (p ? '…' + String(p).slice(-4) : null);

// ---------- Businesses and services ----------
const GENERIC = new Set(['سالن', 'آرایشگاه', 'آرایشگاهی', 'کلینیک', 'مرکز', 'زیبایی', 'پوست', 'خانه', 'استودیو', 'بیوتی', 'دندانپزشکی', 'ناخن', 'اسپا', 'آرایش', 'تخصصی']);
const pad = s => ` ${s} `;

/** Listed businesses (the marketplace) only; unlisted salons are reachable from their own page, not from the assistant. */
export function listedBusinesses(db) {
  return db.prepare(`SELECT id, slug, name FROM businesses b WHERE listed=1
      AND EXISTS(SELECT 1 FROM services s WHERE s.business_id=b.id AND s.active=1)`).all();
}
/** A listed business whose distinctive name word appears in the text ("لیلا" → "سالن لیلا"). */
export function matchBusiness(db, text) {
  const t = pad(norm(text));
  let best = null, score = 0;
  for (const b of listedBusinesses(db)) {
    const full = norm(b.name);
    let s = t.includes(pad(full)) ? 100 : 0;
    for (const w of full.split(' ')) if (w.length >= 3 && !GENERIC.has(w) && t.includes(pad(w))) s += w.length;
    if (s > score) { best = b; score = s; }
  }
  return best;
}

const STOP = new Set(['و', 'با', 'برای', 'مو', 'موی', 'صورت']);
const SYNONYMS = [[/ناخن/, 'مانیکور'], [/اصلاح/, 'کوتاهی'], [/ژلیش|لاک ژل/, 'ژل'], [/رنگ کردن|رنگ موهام/, 'رنگ']];
function scoreService(name, t) {
  const n = norm(name);
  let s = t.includes(pad(n)) ? 50 : 0;
  for (const w of n.split(' ')) if (w.length >= 3 && !STOP.has(w) && t.includes(' ' + w)) s += w.length;
  return s;
}
const withSynonyms = text => { const t = norm(text); return pad(t + ' ' + SYNONYMS.filter(([re]) => re.test(t)).map(([, w]) => w).join(' ')); };
/** Best matching service (by name words) among the given rows, or null. */
export function matchService(services, text) {
  const t = withSynonyms(text);
  let best = null, score = 0;
  for (const s of services) { const sc = scoreService(s.name, t); if (sc > score) { best = s; score = sc; } }
  return best;
}
/** The most distinctive word of a service name, so "کوتاهی مو" also finds a salon whose service is just "کوتاهی". */
export const searchTerm = name => norm(name).split(' ').filter(w => w.length >= 3 && !STOP.has(w)).sort((a, b) => b.length - a.length)[0] || name;
export const activeServices = (db, businessId) =>
  db.prepare('SELECT id, name, duration_min, price FROM services WHERE business_id=? AND active=1 ORDER BY id').all(businessId);
/** Service names offered by listed businesses, most common first (vocabulary for search and suggestion chips). */
export function marketServices(db) {
  return db.prepare(`SELECT s.name, COUNT(*) AS n FROM services s JOIN businesses b ON b.id=s.business_id
      WHERE b.listed=1 AND s.active=1 GROUP BY s.name ORDER BY n DESC, s.name LIMIT 200`).all().map(r => ({ name: r.name }));
}

/** Tool: marketplace search (wraps search v2: synonyms, ranking). Nearby: nearest first, widens once if the first radius is empty. */
export function searchBusinesses(db, { q = '', location = null }, now) {
  const run = radius => {
    const p = new URLSearchParams({ pageSize: '5' });
    if (q) p.set('q', q);
    if (location) { p.set('lat', location.lat); p.set('lng', location.lng); p.set('radius', radius); p.set('sort', 'distance'); }
    return search(db, p, now).results;
  };
  let results = run(15);
  if (!results.length && location) results = run(60);
  return results.slice(0, 5);
}

/** Tool: business facts for support answers (hours, address, prices, cancellation policy). */
export function businessFacts(db, business, now, { paymentsOn }) {
  const hours = businessHours(db, business.id);
  return {
    name: business.name, slug: business.slug, address: business.address || '', city: business.city || '', phone: business.phone || '',
    hours, openNow: openState(hours, business.timezone, now), services: activeServices(db, business.id),
    cancelCutoffMin: business.cancel_cutoff_min, depositPercent: paymentsOn ? business.deposit_percent : 0,
  };
}

/**
 * Tool: free times for a service, filtered by the customer's preference.
 * pref: { date?, time?: {from?, to?, at?}, earliest? }. Returns { slots, movedFrom?, relaxed? }.
 * Scans forward up to 14 days when the asked day is full; drops the time filter only if nothing at all fits.
 */
export function findSlots(db, business, service, pref, now, { limit = 6 } = {}) {
  const today = utcMsToLocal(now, business.timezone).date;
  const first = pref.date && pref.date >= today ? pref.date : today;
  const scan = useTime => {
    const out = [];
    for (let i = 0; i < MAX_SCAN_DAYS && out.length < limit; i++) {
      const date = addDays(first, i);
      let day = getAvailability(db, business, service, date, null, now).map(s => {
        const [h, m] = s.time.split(':').map(Number);
        return { start: s.start, date, min: h * 60 + m };
      });
      const t = useTime ? pref.time : null;
      if (t?.at != null) day = day.filter(s => Math.abs(s.min - t.at) <= 90).sort((a, b) => Math.abs(a.min - t.at) - Math.abs(b.min - t.at));
      else if (t) day = day.filter(s => (t.from == null || s.min >= t.from) && (t.to == null || s.min < t.to));
      // Spread the offer over the day instead of six quarter-hour neighbours.
      const picked = [];
      for (const s of day) if (!picked.some(p => Math.abs(p.min - s.min) < 60)) picked.push(s);
      picked.sort((a, b) => a.min - b.min);
      out.push(...picked.slice(0, Math.min(limit - out.length, pref.date && i === 0 ? limit : 3)));
      if (pref.date && i === 0 && out.length) break; // the asked day has room: offer only that day
    }
    return out;
  };
  let slots = scan(true), relaxed = false;
  if (!slots.length && pref.time) { slots = scan(false); relaxed = slots.length > 0; }
  const movedFrom = pref.date && slots.length && slots[0].date !== pref.date ? pref.date : null;
  return { slots, movedFrom, relaxed, today };
}

/** Tool: a verified phone's upcoming bookings across all businesses (the customer's own data only). */
export function bookingsOf(db, phone, now) {
  return db.prepare(`SELECT bk.id FROM bookings bk JOIN customers c ON c.id=bk.customer_id
      WHERE c.phone=? AND bk.status='confirmed' AND bk.end_ms>? ORDER BY bk.start_ms LIMIT 10`).all(phone, now).map(r => getBooking(db, r.id));
}
/** Name the customer used last time (theirs, shown back to them after OTP), so they need not type it again. */
export function lastNameOf(db, phone) {
  return db.prepare(`SELECT c.name FROM customers c LEFT JOIN bookings bk ON bk.customer_id=c.id WHERE c.phone=?
      ORDER BY bk.created_ms DESC LIMIT 1`).get(phone)?.name || null;
}

// ---------- Confirmations (single use, expiring, idempotent) ----------
export function createConfirmation(db, { conversationId, action, args, phone, businessId = null }, now) {
  const token = randomBytes(24).toString('hex');
  db.prepare('DELETE FROM assistant_confirmations WHERE expires_ms<?').run(now - 7 * 86400000);
  db.prepare(`INSERT INTO assistant_confirmations(token_hash,conversation_id,action,args,phone,business_id,created_ms,expires_ms)
      VALUES(?,?,?,?,?,?,?,?)`).run(sha(token), conversationId, action, JSON.stringify(args), phone, businessId, now, now + CONFIRM_TTL_MS);
  return token;
}
/**
 * Claims a confirmation for execution. Exactly one caller gets state 'claimed' (atomic UPDATE … WHERE used_ms IS NULL);
 * later calls get 'done' with the stored result, or 'running' while the first is still in progress.
 */
export function claimConfirmation(db, token, conversationId, now) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return { state: 'unknown' };
  const row = db.prepare('SELECT * FROM assistant_confirmations WHERE token_hash=?').get(sha(token));
  if (!row || row.conversation_id !== conversationId) return { state: 'unknown' };
  if (row.used_ms != null) return row.result ? { state: 'done', row, result: JSON.parse(row.result) } : { state: 'running', row };
  if (row.expires_ms <= now) return { state: 'expired', row };
  const r = db.prepare('UPDATE assistant_confirmations SET used_ms=? WHERE id=? AND used_ms IS NULL').run(now, row.id);
  if (r.changes !== 1) return { state: 'running', row };
  return { state: 'claimed', row, args: JSON.parse(row.args) };
}
export function finishConfirmation(db, id, result) {
  db.prepare('UPDATE assistant_confirmations SET result=? WHERE id=?').run(JSON.stringify(result), id);
}
/** Withdraws open confirmations of a conversation (the customer said no or changed the plan). */
export function dropConfirmations(db, conversationId, now) {
  db.prepare(`UPDATE assistant_confirmations SET used_ms=?, result='{"ok":false,"error":"dismissed"}'
      WHERE conversation_id=? AND used_ms IS NULL`).run(now, conversationId);
}

// ---------- Activity log ----------
export function logEvent(db, conversationId, action, status, now, { businessId = null, detail = null } = {}) {
  db.prepare('INSERT INTO assistant_events(conversation_id,business_id,action,status,detail,created_ms) VALUES(?,?,?,?,?,?)')
    .run(conversationId, businessId, action, status, detail == null ? null : JSON.stringify(detail), now);
  // Tool calls also go to the shared agent activity log that the owner sees in the panel (no message text, phone masked).
  const tool = AUDIT_TOOL[action];
  if (!tool) return;
  // A commit reports 'ok' or an error code; the other steps report 'ok' or a kind (e.g. business_info 'hours').
  const failed = action.startsWith('commit_') ? status !== 'ok' : status === 'error';
  logAgentEvent(db, { businessId, actorType: 'customer', actorId: `conv:${String(conversationId).slice(0, 8)}`, agent: 'assistant', tool: tool[0],
    scope: 'assistant', risk: tool[1], outcome: failed ? 'error' : 'ok', detail: failed ? { ...(detail || {}), error: status } : detail, now });
}
/** Assistant action -> [shared tool name, risk level]. 'understand' and internal steps are not tool calls. */
const AUDIT_TOOL = {
  search: ['search_businesses', 1], availability: ['get_availability', 1], business_info: ['get_business_info', 1],
  list_bookings: ['list_customer_bookings', 1], pay_status: ['list_customer_bookings', 1], verify: ['verify_phone', 1],
  prepare_book: ['prepare_booking', 1], prepare_cancel: ['prepare_cancel', 1], prepare_reschedule: ['prepare_reschedule', 1],
  commit_book: ['commit_booking', 2], commit_cancel: ['commit_cancel', 2], commit_reschedule: ['commit_reschedule', 2],
};
