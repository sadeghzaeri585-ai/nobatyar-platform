# Nobatyar schema snapshot (from src/db.js, 2026-12-05)

Re-read `src/db.js` before relying on this snapshot. Columns marked (m) are added by `migrate()`.

| Table | Key columns | Notes |
|---|---|---|
| businesses | id, slug UNIQUE, name, timezone='Asia/Tehran', whatsapp, slot_step_min=15, min_notice_min=60, max_days_ahead=60, cancel_cutoff_min=120, deposit_percent (m), about/address/city/phone (m), lat/lng/category/listed (m), rating_count/rating_sum (m) | `ix_businesses_geo(listed,lat,lng)`. The 7 old category codes are in `profile.js` `CATEGORIES`; during the transition the panel writes both the code and `business_categories` |
| services | id, business_id, name, duration_min>0, price (toman), active, catalog_service_id? (m) | optional link to `catalog_services`; name, price and duration stay the business's own |
| staff | id, business_id, name, active | |
| staff_services | (staff_id, service_id) PK | which staff member performs which service |
| working_hours | staff_id, weekday 0-6, start_min, end_min>start_min | minutes from local midnight |
| time_off | id, staff_id, start_ms, end_ms, reason | |
| customers | id, business_id, phone (+98…), name, UNIQUE(business_id, phone) | per business; a global `customer_accounts` table is planned |
| bookings | id, business_id, staff_id, service_id, customer_id, start_ms, end_ms, status CHECK(confirmed/cancelled/completed/no_show), channel, token, created_ms, pay_status='none' (m), completed_ms (m), created_by='customer' (m) | `ix_bookings_staff_time`. The overlap check runs in `tx()` |
| users | id, business_id, phone UNIQUE, name, pass_hash (scrypt), role CHECK(owner/staff), active | panel accounts |
| sessions | id, user_id, token_hash UNIQUE (sha256), expires_ms | 12 h |
| reminders | id, booking_id, kind, due_ms, sent_ms | 24 h and 2 h |
| payments | id, booking_id, gateway, authority UNIQUE, amount_toman, ref_id, status='pending', created_ms, paid_ms | the amount is fixed at request time |
| notifications | id, business_id?, booking_id?, channel, to_addr, body, status, created_ms | outbound log. OTP rows hold `[otp:purpose]`, never the code |
| reviews | id, business_id, booking_id UNIQUE, customer_id, service_id, staff_id, rating 1-5, body≤1000, display_name, source(customer/owner), status(published/pending/hidden/removed), flags, created_ms, edited_ms, reply_body≤1000, reply_user_id, reply_ms | `ix_reviews_business` |
| review_reports | id, review_id, reporter_kind(owner/public), reporter_key, reason(spam/offensive/fake/personal_info/conflict/other), note≤500, status(open/upheld/dismissed), …, UNIQUE(review_id, reporter_key) | the public reporter key is a salted IP hash |
| review_events | id, review_id, actor, action, detail, created_ms | moderation audit |
| platform_admins / admin_sessions | phone UNIQUE, pass_hash / token_hash UNIQUE | platform moderation, separate from the panel |
| otp_codes | id, phone, purpose(booking/panel_login), code_hash (HMAC), created_ms, expires_ms, tries, used_ms, sent | `ix_otp_phone(phone,purpose,created_ms)` |
| phone_proofs | id, phone, token_hash UNIQUE, expires_ms | 15 min proof for public booking (and the assistant) |
| assistant_confirmations | id, token_hash UNIQUE, conversation_id, action CHECK(book/reschedule/cancel), args JSON, phone, business_id?, created_ms, expires_ms (+5 min), used_ms, result JSON | single use: claimed with `UPDATE … WHERE used_ms IS NULL`; a repeat returns `result` |
| assistant_events | id, conversation_id, business_id?, action, status, detail JSON, created_ms | `ix_assistant_events`. No message text or audio; phones masked to the last 4 digits |
| categories | id, parent_id? (NULL = main), slug UNIQUE, name_fa, name_en, icon, seo_title/desc_fa/en, regulated, legacy_code UNIQUE?, active, sort_order | platform reference data, seeded from `src/catalog-seed.js` by `migrate()` (insert-missing only). `ix_categories_parent` |
| catalog_services | id, category_id (subcategory), slug UNIQUE, name_fa, name_en, synonyms_fa/en ('|'-separated), icon, seo_*, active, sort_order | shared service list for search and voice. `ix_catalog_services_category` |
| business_categories | (business_id, category_id) PK, is_primary | business-owned. Backfilled once from the old `businesses.category` code. `ix_business_categories_category` |

## Planned by the Blueprint (not built; needs approval)

- `branches`
- `images` (category/service/cover/gallery/staff; resize in the browser), `businesses.verified_status`, `slot_cache`: later phases of the discovery proposal
- `media` (object storage)
- `resources` and `service_resources`
- `customer_accounts`
- `refunds`
- `services.kind`, `capacity` and `category_id`
- `payments.currency` and `provider`
- `businesses.country`, `currency` and `locale`
