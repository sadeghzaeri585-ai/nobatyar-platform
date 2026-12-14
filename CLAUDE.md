# Nobatyar — project instructions

Nobatyar (نوبت‌یار) is an Iranian booking SaaS that is growing from a single-salon booking engine into a beauty & clinic
discovery/booking marketplace. The source of truth for product and architecture decisions is the
**Nobatyar Product & Technical Blueprint** (https://claude.ai/artifact/UYz7bCAqzgkG8i5LEEwuNv).

## Layout

- This repository (`nobatyar-backend/`) is the real application. Run every npm command from the repository root.
- The design-reference `*.html` files (`landing.html`, `nearby.html`, `admin.html`, …) live in the parent folder `E:\Nobatyar`, not in this repo. They are static references, not connected to the API. Do not wire them up or treat them as production code.
- `.claude/skills/` holds the project skills. See `.claude/skills/README.md`.

## Stack (do not assume anything else)

- Node 22.13+, ES modules, **zero npm dependencies**. Built-ins only: `node:http`, `node:sqlite` (`DatabaseSync`), `node:test`, `node:crypto`, global `fetch`.
- SQLite file DB, schema in `src/db.js` (`SCHEMA` + additive `migrate()`).
- Static pages in `public/` (vanilla JS modules, RTL Persian, `shared.js` / `shared.css`).
- Integrations: Kavenegar (SMS/OTP), Zarinpal (deposits), Neshan maps with an OSM fallback.
- Deployment: Docker, with Caddy for HTTPS (`Dockerfile`, `docker-compose.yml`, `Caddyfile`, `DEPLOY.md`).

## Non-negotiable rules

1. **Grow the existing code, do not rewrite it.** No NestJS/Next.js/ORM/framework migration unless the Blueprint step for it is approved.
2. **All tests stay green.** `npm test` must pass before you call work done. Add tests with every behaviour change.
3. **Tenant isolation:** every panel query is scoped by `business_id`, and every new business-owned table has that column.
4. **Money and bookings go only through the booking engine** (`booking.js`, `availability.js`, `payments/service.js`). The verified amount is always the stored amount.
5. **Secrets live only in `.env`** (gitignored). Never print, commit, log or paste keys (Neshan, Kavenegar, Zarinpal, `OTP_PEPPER`, `REPORT_SALT`).
6. **Real SMS is guarded:** it needs `SMS_LIVE=1`. Keep `SMS_ALLOWLIST` set while the DB holds sample numbers. Never text numbers you did not get from the user.

## Ask the user first (explicit approval required)

- Major architectural changes: a new runtime dependency, framework, service, queue, or language migration.
- Database changes beyond an additive `migrate()` step, any destructive migration, or the PostgreSQL move.
- New or changed external integrations (providers, endpoints, credentials, webhooks).
- Anything touching production: `.env` values, `docker-compose.yml`/`Caddyfile`/`Dockerfile` behaviour, deploys, live payments or SMS.
- Destructive operations: deleting data or files, resetting the DB, force-pushing.

When you ask, give the options with a recommended default, in plain Persian (the user prefers Persian; inline questions, not dialogs).

## Commands (from the repository root)

`npm test` · `npm start` (port 3000) · `npm run demo` (port 3001, seeded, OTP on, SMS dry-run) · `npm run seed` · `npm run backup` · `npm run admin:create`
