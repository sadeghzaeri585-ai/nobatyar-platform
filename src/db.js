import { DatabaseSync } from 'node:sqlite';
import { faNorm } from './text.js';
import { seedCatalog, backfillBusinessCategories } from './catalog.js';

export const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS businesses(
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran', whatsapp TEXT,
  slot_step_min INTEGER NOT NULL DEFAULT 15, min_notice_min INTEGER NOT NULL DEFAULT 60,
  max_days_ahead INTEGER NOT NULL DEFAULT 60, cancel_cutoff_min INTEGER NOT NULL DEFAULT 120);
CREATE TABLE IF NOT EXISTS services(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  name TEXT NOT NULL, duration_min INTEGER NOT NULL CHECK(duration_min>0),
  price INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS staff(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS staff_services(
  staff_id INTEGER NOT NULL REFERENCES staff(id), service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY(staff_id, service_id));
CREATE TABLE IF NOT EXISTS working_hours(
  staff_id INTEGER NOT NULL REFERENCES staff(id), weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6),
  start_min INTEGER NOT NULL, end_min INTEGER NOT NULL CHECK(end_min>start_min));
CREATE TABLE IF NOT EXISTS time_off(
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  phone TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(business_id, phone));
CREATE TABLE IF NOT EXISTS bookings(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id), service_id INTEGER NOT NULL REFERENCES services(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN('confirmed','cancelled','completed','no_show')),
  channel TEXT NOT NULL DEFAULT 'web', token TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_bookings_staff_time ON bookings(staff_id, start_ms, end_ms);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN('owner','staff')), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE, expires_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reminders(
  id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id),
  kind TEXT NOT NULL, due_ms INTEGER NOT NULL, sent_ms INTEGER);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id), gateway TEXT NOT NULL,
  authority TEXT NOT NULL UNIQUE, amount_toman INTEGER NOT NULL, ref_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending', created_ms INTEGER NOT NULL, paid_ms INTEGER);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY, business_id INTEGER, booking_id INTEGER, channel TEXT NOT NULL,
  to_addr TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reviews(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id), service_id INTEGER NOT NULL REFERENCES services(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  body TEXT CHECK(body IS NULL OR length(body) <= 1000),
  display_name TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'customer' CHECK(source IN('customer','owner')),
  status TEXT NOT NULL DEFAULT 'published' CHECK(status IN('published','pending','hidden','removed')),
  flags TEXT, created_ms INTEGER NOT NULL, edited_ms INTEGER,
  reply_body TEXT CHECK(reply_body IS NULL OR length(reply_body) <= 1000), reply_user_id INTEGER REFERENCES users(id), reply_ms INTEGER);
CREATE INDEX IF NOT EXISTS ix_reviews_business ON reviews(business_id, status, created_ms DESC);
CREATE TABLE IF NOT EXISTS review_reports(
  id INTEGER PRIMARY KEY, review_id INTEGER NOT NULL REFERENCES reviews(id),
  reporter_kind TEXT NOT NULL CHECK(reporter_kind IN('owner','public')), reporter_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN('spam','offensive','fake','personal_info','conflict','other')),
  note TEXT CHECK(note IS NULL OR length(note) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN('open','upheld','dismissed')),
  created_ms INTEGER NOT NULL, resolved_ms INTEGER, resolved_by INTEGER,
  UNIQUE(review_id, reporter_key));
CREATE TABLE IF NOT EXISTS review_events(
  id INTEGER PRIMARY KEY, review_id INTEGER NOT NULL REFERENCES reviews(id),
  actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS platform_admins(
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS admin_sessions(
  id INTEGER PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES platform_admins(id),
  token_hash TEXT NOT NULL UNIQUE, expires_ms INTEGER NOT NULL);
-- One-time SMS codes. Only an HMAC of the code is stored; rows are kept for rate limiting and audit.
CREATE TABLE IF NOT EXISTS otp_codes(
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN('booking','panel_login')),
  code_hash TEXT NOT NULL, created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0, used_ms INTEGER, sent INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS ix_otp_phone ON otp_codes(phone, purpose, created_ms);
-- Short-lived proof that a phone number passed OTP; required by public booking when booking OTP is on.
CREATE TABLE IF NOT EXISTS phone_proofs(
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_ms INTEGER NOT NULL);
-- Customer assistant: a single-use, short-lived confirmation for each action that changes a booking.
-- Only a hash of the token is stored; result keeps the outcome so a repeated confirm returns it instead of acting twice.
CREATE TABLE IF NOT EXISTS assistant_confirmations(
  id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN('book','reschedule','cancel')), args TEXT NOT NULL, phone TEXT NOT NULL,
  business_id INTEGER REFERENCES businesses(id), created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, used_ms INTEGER, result TEXT);
-- Assistant activity log: understood intent, tool calls and outcomes. No message text or audio; phone numbers masked.
CREATE TABLE IF NOT EXISTS assistant_events(
  id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, business_id INTEGER, action TEXT NOT NULL,
  status TEXT NOT NULL, detail TEXT, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_assistant_events ON assistant_events(conversation_id, created_ms);
-- Customer assistant conversations, kept across restarts (N9). id = sha256 of the conversation id. state holds only the
-- task without its free text, the last offered list and the salon in focus: never message text, phone, phone proof,
-- name or location (see assistant/state.js). A marketplace conversation can span salons, so it has no business_id.
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY, state TEXT NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_conversations_expires ON conversations(expires_ms);
-- Customer message consent (N10), append-only: the latest row per business, customer and purpose is the current status.
-- service = reminders and review requests (allowed unless withdrawn); marketing = campaigns (only if granted).
CREATE TABLE IF NOT EXISTS customer_consents(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), customer_id INTEGER NOT NULL REFERENCES customers(id),
  purpose TEXT NOT NULL CHECK(purpose IN('service','marketing')), status TEXT NOT NULL CHECK(status IN('granted','withdrawn')),
  source TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_customer_consents ON customer_consents(business_id, customer_id, purpose, id);
-- Idempotency keys for retried write requests (public booking): one stored response per (business, key), kept 24 h.
CREATE TABLE IF NOT EXISTS idempotency_keys(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), key TEXT NOT NULL,
  request_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('pending','done')), http_status INTEGER, response TEXT,
  created_ms INTEGER NOT NULL, UNIQUE(business_id, key));
CREATE INDEX IF NOT EXISTS ix_idempotency_created ON idempotency_keys(created_ms);
-- Deposit refunds: started by the owner (or an approved request), one per payment. 'manual' = the owner refunds in the
-- gateway panel and then marks it done; 'pending' only exists while the gateway call is running.
CREATE TABLE IF NOT EXISTS refunds(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), booking_id INTEGER NOT NULL REFERENCES bookings(id),
  payment_id INTEGER NOT NULL UNIQUE REFERENCES payments(id), amount_toman INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN('pending','manual','done')), gateway_ref TEXT, reason TEXT, actor TEXT NOT NULL,
  created_ms INTEGER NOT NULL, done_ms INTEGER);
CREATE INDEX IF NOT EXISTS ix_refunds_business ON refunds(business_id, created_ms);
-- Agent activity log: every tool call and sensitive action (customer, owner, API key, agent). No message text or secrets.
CREATE TABLE IF NOT EXISTS agent_events(
  id INTEGER PRIMARY KEY, business_id INTEGER REFERENCES businesses(id), actor_type TEXT NOT NULL, actor_id TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '', tool TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', risk INTEGER NOT NULL DEFAULT 1,
  outcome TEXT NOT NULL, detail TEXT, approval_id INTEGER, cost_micros INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_agent_events_business ON agent_events(business_id, id);
-- Human approval queue for Level 3 actions. Executed once, by the owner's approve click.
CREATE TABLE IF NOT EXISTS approvals(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), action TEXT NOT NULL, args TEXT NOT NULL,
  summary TEXT NOT NULL, requested_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN('pending','approved','rejected','expired','failed')),
  decided_by TEXT, decided_ms INTEGER, result TEXT, created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_approvals_business ON approvals(business_id, status, id);
-- API keys for agents and partner systems: one business, fixed scopes, only the sha256 is stored, revocable.
CREATE TABLE IF NOT EXISTS api_keys(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), name TEXT NOT NULL, prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_by INTEGER, created_ms INTEGER NOT NULL,
  last_used_ms INTEGER, revoked_ms INTEGER);
CREATE INDEX IF NOT EXISTS ix_api_keys_business ON api_keys(business_id);
-- M2: a time an assistant proposed (MCP propose_booking), kept for a few minutes until the customer confirms on the booking
-- page. Only the sha256 of the hold token is stored. A used or expired hold blocks nothing.
CREATE TABLE IF NOT EXISTS booking_holds(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), service_id INTEGER NOT NULL REFERENCES services(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id), start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL DEFAULT 'mcp', requester TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
  used_ms INTEGER, booking_id INTEGER REFERENCES bookings(id));
CREATE INDEX IF NOT EXISTS ix_booking_holds_staff ON booking_holds(staff_id, expires_ms);
CREATE INDEX IF NOT EXISTS ix_booking_holds_business ON booking_holds(business_id, expires_ms);
-- AI gateway usage per business (or 'platform') per UTC day, for the daily call/token caps.
CREATE TABLE IF NOT EXISTS ai_usage(
  bucket TEXT NOT NULL, day TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(bucket, day));
-- Marketplace taxonomy (platform-wide reference data): main category (parent_id NULL) → subcategory → catalog service.
-- legacy_code maps the old businesses.category codes. regulated = needs a licence check before a "verified" badge.
CREATE TABLE IF NOT EXISTS categories(
  id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES categories(id), slug TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL, name_en TEXT NOT NULL, icon TEXT,
  seo_title_fa TEXT, seo_desc_fa TEXT, seo_title_en TEXT, seo_desc_en TEXT,
  regulated INTEGER NOT NULL DEFAULT 0, legacy_code TEXT UNIQUE,
  active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_categories_parent ON categories(parent_id, active, sort_order);
CREATE TABLE IF NOT EXISTS catalog_services(
  id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), slug TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL, name_en TEXT NOT NULL, synonyms_fa TEXT, synonyms_en TEXT, icon TEXT,
  seo_title_fa TEXT, seo_desc_fa TEXT, seo_title_en TEXT, seo_desc_en TEXT,
  active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_catalog_services_category ON catalog_services(category_id, active, sort_order);
-- Which categories a business belongs to (one primary). Business-owned: always filtered by business_id.
CREATE TABLE IF NOT EXISTS business_categories(
  business_id INTEGER NOT NULL REFERENCES businesses(id), category_id INTEGER NOT NULL REFERENCES categories(id),
  is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(business_id, category_id));
CREATE INDEX IF NOT EXISTS ix_business_categories_category ON business_categories(category_id, business_id);
-- Business photos (phase 6): cover 16:9, gallery 4:3, staff 1:1 (ref_id = staff id). Files live in <mediaDir>/<storage_key>/<width>.<ext>;
-- storage_key = sha256 of the largest variant, variants = the widths stored ('400,800,1600'). Shown only after a moderator approves.
-- 'removed' = taken down by the owner or replaced by a newer approved cover/staff photo (kept for the record, never served).
CREATE TABLE IF NOT EXISTS images(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  kind TEXT NOT NULL CHECK(kind IN ('cover','gallery','staff')), ref_id INTEGER,
  storage_key TEXT NOT NULL, mime TEXT NOT NULL CHECK(mime IN ('image/webp','image/jpeg','image/png')),
  width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL, variants TEXT NOT NULL,
  alt_fa TEXT NOT NULL, alt_en TEXT, credit TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','removed')), reject_reason TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, reviewed_ms INTEGER, reviewed_by INTEGER REFERENCES platform_admins(id));
CREATE INDEX IF NOT EXISTS ix_images_business ON images(business_id, kind, status);
CREATE INDEX IF NOT EXISTS ix_images_status ON images(status, created_ms);
CREATE INDEX IF NOT EXISTS ix_images_key ON images(storage_key, status);
-- Products (C1a): a business's own goods. Price and stock live on the variant; every product has at least one variant.
-- 'draft' is never shown to customers; 'archived' keeps old orders readable. Variants are switched off, never deleted.
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
  title TEXT NOT NULL, description TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','archived')),
  created_by TEXT NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_products_business ON products(business_id, status);
-- on_hand = units in the shop; reserved = units held by unpaid orders (C1b). Available to sell = on_hand - reserved.
CREATE TABLE IF NOT EXISTS product_variants(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), product_id INTEGER NOT NULL REFERENCES products(id),
  label TEXT NOT NULL DEFAULT '', sku TEXT, price_toman INTEGER NOT NULL CHECK(price_toman >= 0),
  track_stock INTEGER NOT NULL DEFAULT 1, on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0), active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK(reserved <= on_hand));
CREATE INDEX IF NOT EXISTS ix_variants_product ON product_variants(product_id, sort_order);
CREATE UNIQUE INDEX IF NOT EXISTS ux_variants_sku ON product_variants(business_id, sku) WHERE sku IS NOT NULL;
-- Stock ledger: one row per change, never edited. Order reasons (reserve/release/sell) arrive with C1b.
CREATE TABLE IF NOT EXISTS stock_movements(
  id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), variant_id INTEGER NOT NULL REFERENCES product_variants(id),
  delta INTEGER NOT NULL, reserved_delta INTEGER NOT NULL DEFAULT 0, on_hand_after INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('initial','manual','correction','damaged','returned','reserve','release','sell')),
  note TEXT, order_id INTEGER, actor TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_stock_variant ON stock_movements(variant_id, id);
`;

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  // Used by discovery search so Persian spelling variants match (needs Node >= 22.13).
  db.function('fa_norm', { deterministic: true }, s => (s == null ? null : faNorm(s)));
  db.exec(SCHEMA);
  migrate(db);
  return db;
}
/**
 * True while a transaction is open on this connection. DatabaseSync#isTransaction only exists from Node 22.16, but
 * package.json allows 22.13, so on older versions SQLite itself is asked: a deferred BEGIN fails inside an open
 * transaction, and outside one it takes no lock and is rolled back at once.
 */
export function inTransaction(db) {
  if (typeof db.isTransaction === 'boolean') return db.isTransaction;
  try { db.exec('BEGIN'); } catch (e) { if (/within a transaction/i.test(e.message)) return true; throw e; }
  db.exec('ROLLBACK');
  return false;
}
/**
 * Runs fn inside BEGIN IMMEDIATE (write lock) so two bookings cannot grab the same slot.
 * Called inside an open transaction (the business builder runs several engine calls as one unit), it uses a savepoint
 * instead, so a failing inner call undoes only its own writes and the outer caller decides about the rest.
 */
let savepoints = 0;
export function tx(db, fn) {
  if (inTransaction(db)) {
    const sp = `sp${++savepoints}`;
    db.exec(`SAVEPOINT ${sp}`);
    try { const r = fn(); db.exec(`RELEASE ${sp}`); return r; }
    catch (e) { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); throw e; }
  }
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** Adds columns introduced after the first release, so existing databases keep working. */
export function migrate(db) {
  const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(r => r.name === c);
  if (!has('businesses', 'deposit_percent')) db.exec('ALTER TABLE businesses ADD COLUMN deposit_percent INTEGER NOT NULL DEFAULT 0');
  if (!has('bookings', 'pay_status')) db.exec("ALTER TABLE bookings ADD COLUMN pay_status TEXT NOT NULL DEFAULT 'none'");
  // Public profile (customer booking page).
  for (const c of ['about', 'address', 'city', 'phone']) if (!has('businesses', c)) db.exec(`ALTER TABLE businesses ADD COLUMN ${c} TEXT`);
  // Marketplace discovery ("near me"): location, category, explicit opt-in.
  for (const [c, t] of [['lat', 'REAL'], ['lng', 'REAL'], ['category', 'TEXT'], ['listed', 'INTEGER NOT NULL DEFAULT 0']]) if (!has('businesses', c)) db.exec(`ALTER TABLE businesses ADD COLUMN ${c} ${t}`);
  db.exec('CREATE INDEX IF NOT EXISTS ix_businesses_geo ON businesses(listed, lat, lng)');
  // Reviews: cached rating (published reviews only), completion time, and who created the booking.
  for (const c of ['rating_count', 'rating_sum']) if (!has('businesses', c)) db.exec(`ALTER TABLE businesses ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  if (!has('bookings', 'completed_ms')) db.exec('ALTER TABLE bookings ADD COLUMN completed_ms INTEGER');
  if (!has('bookings', 'created_by')) db.exec("ALTER TABLE bookings ADD COLUMN created_by TEXT NOT NULL DEFAULT 'customer'");
  // Taxonomy: optional link from a business's own service to a catalog service (its name, price and duration stay its own).
  if (!has('services', 'catalog_service_id')) db.exec('ALTER TABLE services ADD COLUMN catalog_service_id INTEGER REFERENCES catalog_services(id)');
  // Business builder (V1): publish state and the storefront settings (model, modules, colours) as validated JSON.
  // Every business that existed before stays 'live'; only businesses created through the builder start as 'draft'.
  if (!has('businesses', 'status')) db.exec("ALTER TABLE businesses ADD COLUMN status TEXT NOT NULL DEFAULT 'live'");
  if (!has('businesses', 'storefront')) db.exec('ALTER TABLE businesses ADD COLUMN storefront TEXT');
  if (!has('businesses', 'published_ms')) db.exec('ALTER TABLE businesses ADD COLUMN published_ms INTEGER');
  // Step 0 (N1): how many bookings each phone proof has placed (capped in otp.js).
  if (!has('phone_proofs', 'bookings')) db.exec('ALTER TABLE phone_proofs ADD COLUMN bookings INTEGER NOT NULL DEFAULT 0');
  seedCatalog(db);              // inserts missing taxonomy rows only
  backfillBusinessCategories(db); // old businesses.category code → primary category, once per business
}
