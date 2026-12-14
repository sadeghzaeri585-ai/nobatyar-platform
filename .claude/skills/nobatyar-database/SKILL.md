---
name: nobatyar-database
description: Database engineering for Nobatyar (SQLite via node:sqlite DatabaseSync; schema and additive migrate() in src/db.js). Use when adding a table/column/index, writing or optimising SQL, changing constraints, reasoning about the booking lock or tenant scoping, backups/restore, or planning the PostgreSQL + PostGIS migration. Any migration requires the user's approval before it is applied to a real database.
argument-hint: "[table, query or migration]"
---

# Database — Nobatyar

The full current schema is in [references/schema.md](references/schema.md). Always re-check `src/db.js`, because it is the source of truth.

## How the schema evolves

- `SCHEMA` holds `CREATE TABLE IF NOT EXISTS …` for the tables. `openDb(path)` runs `SCHEMA`, then `migrate(db)`, on every start.
- `migrate()` is **additive and idempotent**. It checks `PRAGMA table_info` with `has(table, col)`, then `ALTER TABLE … ADD COLUMN`
  with a safe default. Indexes use `CREATE INDEX IF NOT EXISTS`.
- New tables go into `SCHEMA` (with `IF NOT EXISTS`), so old databases gain them on the next start.
- Test every migration with an "old database" test. There is one in the suite: `migration: a database from before reviews opens…`.
  Build a DB with the old shape, open it with `openDb`, assert the new columns, the kept rows, and that a re-open works.

## Rules

- **Tenant column.** Every business-owned table has `business_id INTEGER NOT NULL REFERENCES businesses(id)`. Every panel query filters on it.
- **Times are UTC epoch ms** in `*_ms INTEGER` columns. The business `timezone` is for display and rules only.
- **Money is an integer.**
  - Toman today: `services.price`, `payments.amount_toman`. The gateway gets rial, which is ×10.
  - Blueprint target: smallest unit plus a `currency` column. Do not mix units in one column.
- **Enums as `TEXT` with a `CHECK(... IN (...))`.** Widening a CHECK in SQLite needs a table rebuild. That is **not additive**, so ask first.
- **Secrets are hashed.** Session and proof tokens are stored as `sha(token)`. OTP codes are an HMAC. Passwords are scrypt (`auth.js`). Never store raw tokens or codes.
- **Constraints over app checks** where SQLite can enforce them: `UNIQUE(business_id, phone)` and `reviews.booking_id UNIQUE`.
- **`PRAGMA foreign_keys = ON`** is in `SCHEMA`. Keep referential integrity.
- **Concurrency.**
  - Writes that check availability run in `tx()` (`BEGIN IMMEDIATE`), which gives one writer at a time.
  - Keep transactions short and synchronous. Never `await` inside them.
- **Indexes.** Add one for every new hot filter, for example `ix_bookings_staff_time`, `ix_businesses_geo`, `ix_reviews_business`, `ix_otp_phone`. Check with `EXPLAIN QUERY PLAN`.
- **Parameters only.** Use `db.prepare('… ?').run/get/all(values)`. Never interpolate user input. The only interpolation allowed is a fixed identifier from code, as in `PRAGMA table_info(${t})`.

## Approval required (ask in Persian, with a recommended option)

- Any migration that will run against a real database, even an additive one, when it changes data meaning.
- Anything destructive: drop or rename a column or table, rebuild a table, change a CHECK, backfill or delete rows.
- The PostgreSQL / PostGIS move. Blueprint plan:
  - A data interface.
  - The same test suite running on both databases.
  - An exclusion constraint for the booking lock.
  - A `geography` column with a GiST index, and `ST_DWithin` plus KNN for `/api/discover`.
- Never run `DELETE`/`UPDATE` against `nobatyar.db` or a server DB yourself. Propose the SQL and let the user run it, or get explicit approval.

## Backups

- `npm run backup [-- dir]` runs `VACUUM INTO` (`src/backup.js`), which gives a consistent copy while the server keeps running. It keeps `BACKUP_KEEP` copies (default 14).
- The server also backs up daily when `BACKUP_DIR` is set. In Docker the folder is `/data/backups`.
- Take a backup before any approved migration on a real database.

## Working on data locally

- Tests use `openDb()` (in-memory) plus `seedSalon(db)` / `seedOwner(db, bid, phone, pass)` from `src/seed.js`.
- `nobatyar.db` in the backend folder is the dev database. It contains sample phone numbers, so never point real SMS at it without `SMS_ALLOWLIST`.
