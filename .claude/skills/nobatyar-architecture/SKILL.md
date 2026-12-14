---
name: nobatyar-architecture
description: System architecture for Nobatyar. Use when deciding where new code belongs, adding a module, evaluating a new dependency/service/framework, planning the Blueprint migration path (TypeScript, PostgreSQL+PostGIS, Redis/queue, Next.js for public pages), multi-market (currency/locale/timezone) design, or any "should we use X" / "معماری" question. Produces options with trade-offs and a recommendation; never executes a major change without approval.
argument-hint: "[decision or component]"
---

# Architecture — Nobatyar

## Current shape: a modular monolith

```
public/*.html (vanilla JS, RTL) ──HTTP JSON──> src/server.js (node:http router, createApp)
   ├─ booking core: availability.js · booking.js · db.js tx() (BEGIN IMMEDIATE lock)
   ├─ panel: admin.js · reports.js · auth.js (Bearer sessions, owner/staff)
   ├─ marketplace: discover.js · profile.js · reviews.js · platform.js (platform admins)
   ├─ otp.js · phone.js · text.js (faNorm, latinDigits) · time.js (tz math)
   ├─ notifier.js + messages.js ──> channels/ (sms=Kavenegar, bale/eitaa/telegram = console)
   └─ payments/service.js ──> payments/zarinpal.js (+ mock gateway, dev only)
SQLite (node:sqlite) · in-process timers (reminders, expiry, rating repair, daily backup)
```

- `createApp({...})` takes all dependencies: db, adapters, gateway, now, limits, flags. Tests inject fakes. Keep new
  dependencies injectable the same way. Never import a provider directly into business logic.
- Errors: throw `AppError(status, code, message, details)` (`src/errors.js`). The router maps it to `{error, message, ...details}`.

## Decided (Blueprint)

- **Extend, don't rewrite.** NestJS is not needed now. Revisit only if the team grows.
- **Migration path.** Every step keeps all tests green.
  1. Gradual TypeScript: JSDoc plus `checkJs` first.
  2. PostgreSQL behind a data interface. The same tests run on both databases. An exclusion constraint replaces `BEGIN IMMEDIATE`.
  3. PostGIS for discovery: geography column plus GiST. The `/api/discover` contract stays fixed.
  4. Redis plus a job queue: reminders and expiry move off `setInterval`, and limiters become shared.
  5. Next.js only for public SEO pages (discovery and profile). The panel can stay light.
  6. Docker and HTTPS. Done.
- **Multi-market.** Each business has a country, currency, locale and timezone. The gateway is chosen from that, and booking code
  never names a specific gateway. Amounts are stored in the currency's smallest unit with a currency code. Dates are stored in UTC.
- **AI layer.**
  - Model-agnostic gateway.
  - Agents call only controlled engine tools.
  - Every tool call is logged.
  - Per-business rate limit and cost cap. See the `nobatyar-ai-agents` skill.
- **Every external service sits behind an interface with a domestic fallback.** Iran restrictions apply to maps, AI models and hosting.

## Placement rules

| New thing | Goes in |
|---|---|
| Booking/availability rule | `availability.js` / `booking.js`, inside `tx()` if it writes |
| Owner/staff panel endpoint | `admin.js` (+ route in `server.js`), scoped by `user.businessId` |
| Public marketplace read | its own module (like `discover.js`), rate-limited per IP |
| Provider (SMS, gateway, map, AI) | adapter in `channels/`, `payments/`, … built from env in `main()` and injected |
| Persian text normalisation | `text.js`; time zones → `time.js` |
| Schema change | `db.js` `migrate()` (see `nobatyar-database`) |

## Decision procedure

1. State the problem and the Blueprint constraint it touches.
2. Give 2-3 options. For each: the change, cost, risk, reversibility, effect on the zero-dependency rule, and effect on tests.
3. Recommend one. Say what would change your mind.
4. If it is a **major change**, stop and get the user's explicit approval before any code. Major means: a new dependency, a framework, a database engine, a service or process, a breaking API contract, or a production topology change. Ask inline in Persian with a recommended default.
5. After approval, record the decision in the Blueprint (decision table or migration list).

## Red flags

- Adding an npm package for something Node 22 already has (fetch, test runner, sqlite, crypto).
- Booking or payment logic outside the engine, or an agent writing to the DB directly.
- Global singletons that tests cannot replace.
- In-memory state assumed to be shared across instances. The limiters and OTP pepper are per-process today, so the app is single-instance.
