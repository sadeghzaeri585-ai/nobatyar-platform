# Nobatyar backend architecture

This file describes the code as it is. Product decisions and the roadmap live in the
**Nobatyar Product & Technical Blueprint** (https://claude.ai/artifact/UYz7bCAqzgkG8i5LEEwuNv); the planned
Operations (AAAS) layer is in its tab «معماری Operations (AAAS)»
(https://claude.ai/artifact/UYz7bCAqzgkG8i5LEEwuNv#8e0dfe17-52e2).

## Shape

One Node.js service (a modular monolith), zero npm dependencies, one SQLite file.

| Part | What it is |
| --- | --- |
| Runtime | Node 22.13+ (ES modules); built-ins only: `node:http`, `node:sqlite` (`DatabaseSync`), `node:crypto`, `node:test`, global `fetch` |
| HTTP | `src/server.js`: one `createApp()` with a hand-written router; JSON errors as `{error, message}` |
| Data | `src/db.js`: `SCHEMA` (38 tables) + additive `migrate()`; every write that must be atomic goes through `tx()` |
| Pages | `public/`: vanilla JS modules, RTL Persian, `shared.js` / `shared.css`; served from a fixed allowlist |
| Deploy | `Dockerfile`, `docker-compose.yml`, `Caddyfile` (HTTPS), daily SQLite backup; see `DEPLOY.md` |

`tx()` opens `BEGIN IMMEDIATE`; called inside an open transaction it uses a savepoint instead. It detects an open
transaction with `inTransaction()`, which also works on Node versions before 22.16 (no `DatabaseSync#isTransaction`).

## Modules (`src/`)

| Area | Files | Role |
| --- | --- | --- |
| Booking engine | `booking.js`, `availability.js`, `holds.js`, `idempotency.js` | The only path that creates, moves or cancels bookings |
| Payments | `payments/service.js`, `payments/zarinpal.js`, `payments/refunds.js` | Deposits; the verified amount is always the stored amount; owner-approved refunds |
| Identity | `auth.js`, `otp.js`, `platform.js`, `phone.js` | Owner/staff sessions (HttpOnly cookie for the panel pages), SMS codes and phone proofs, platform admins |
| Owner panel API | `admin.js`, `reports.js`, `profile.js`, `media.js` | Services, staff, hours, settings, photos; every query scoped by `business_id` |
| Marketplace | `catalog.js`, `catalog-admin.js`, `discover.js`, `search.js`, `understand.js`, `reviews.js` | Taxonomy, discovery, search, reviews |
| Business builder | `builder/interpret.js`, `builder/ops.js`, `storefront.js`, `products.js` | Voice/text → typed changes → preview → apply → publish; products and stock ledger |
| Assistant | `assistant/nlu.js`, `assistant/engine.js`, `assistant/state.js`, `assistant/tools.js` | Customer assistant; acts only through controlled tools with single-use confirmations. Conversations survive a restart (table `conversations`, 30 minutes); phone, phone proof, name, location and message text stay in memory only |
| Agent layer | `agents/registry.js`, `agents/tools.js`, `agents/apikeys.js`, `agents/approvals.js`, `agents/audit.js`, `mcp.js` | Tool registry (schema, scope, risk), API keys, owner approval queue, activity log, MCP server |
| AI | `ai/gateway.js` | Provider-neutral LLM gateway with daily caps; off by default, rules are the fallback |
| Messages | `channels/`, `notifier.js`, `messages.js`, `consents.js` | Kavenegar SMS (real only with `SMS_LIVE=1`), dry-run adapters for other channels. Customer consent per salon (table `customer_consents`, append-only) |

## Rules the code keeps

1. Money and bookings change only through the booking engine and the payment service.
2. Every owner-panel query is scoped by `business_id`; every business-owned table has that column.
3. Agents and the assistant call registry tools; they never run SQL or book directly. Level 3 actions wait for the owner.
4. Secrets come only from `.env`; nothing logs message text, codes or keys.
5. Reminders and review requests stop when the customer opts out; offers need explicit consent. Booking confirmations,
   cancellations and OTP codes are always sent.
6. Schema changes are additive (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN` in `migrate()`).

## Integration status

| Integration | Status |
| --- | --- |
| Kavenegar SMS | Built; tested once with a real message |
| Zarinpal deposits | Built; tested against the simulator only |
| Neshan maps | Built; OpenStreetMap fallback |
| LLM provider | Gateway built, no provider chosen (off) |
| Bale / Eitaa / Telegram | Dry-run adapters only (log to `notifications`) |
| Email, WhatsApp Business, OCR, UAE payments | Not built (planned in the Operations tab) |

## Tests

`npm test` runs every file in `test/` with `node:test`; tests use in-memory or temp-directory databases and never
touch the network. GitHub Actions runs the same command on every push and pull request.
