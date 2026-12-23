---
name: nobatyar-security
description: Security engineering for Nobatyar — auth and sessions, OTP abuse, tenant isolation, rate limiting behind the Caddy proxy, XSS/SQL injection, secrets handling (.env, Kavenegar/Zarinpal/Neshan keys), payment integrity, privacy of phone numbers and IPs, review abuse, and dependency/supply-chain policy. Use for a security review of a change, threat-modelling a feature, handling a suspected vulnerability or leaked key, or before launch ("امنیت", "audit", "pentest checklist").
argument-hint: "[feature, file or concern]"
---

# Security — Nobatyar

## Existing controls (keep them; a regression is a blocker)

| Area | Control | Where |
|---|---|---|
| Passwords | scrypt with a salt, timing-safe compare, dummy hash for unknown phones | `auth.js` |
| Sessions | 64-hex token, stored as sha256, 12 h expiry (admin 8 h), `active=1` check. Pages: HttpOnly SameSite=Strict cookie (`ny_sess`, `ny_admin` on `/api/platform`), Secure on https; cookie-authenticated writes must carry this site's `Origin`. Scripts: Bearer header | `auth.js`, `platform.js`, `server.js` |
| Login brute force | 5 failures per phone+IP per 15 min | `makeLimiter` |
| OTP | HMAC with pepper, 2 min, 5 tries then lock, 60 s resend, 5 codes per hour per phone, per-IP limits, same answer for unknown panel phones, code never in the DB/API/notifications | `otp.js` |
| Booking by phone | 15-min `phone_proofs` bound to the phone | `otp.js` |
| Tenant isolation | `business_id` on every panel query and update | `admin.js`, `reports.js`, `reviews.js` |
| Double booking | `tx()` `BEGIN IMMEDIATE` around check+insert | `booking.js` |
| Payment integrity | verify with the stored amount, idempotent callback, mock gateway dev-only | `payments/service.js` |
| SQL injection | prepared statements only | everywhere |
| XSS | `h()` uses text nodes; no `innerHTML` with data; `nosniff`, `no-referrer` | `public/shared.js`, `server.js` |
| Static files | fixed allowlist, so no path traversal | `server.js` `FILES` |
| Body size | 100 kB cap | `readJson` |
| Client IP | `clientIp(req, trustProxy)` uses the last X-Forwarded-For hop only with `TRUST_PROXY=1`; the app port is not published | `server.js`, `docker-compose.yml` |
| Transport | Caddy auto-HTTPS + HSTS (1 year, no preload) | `Caddyfile` |
| Reviews | only for completed bookings, one per booking, salted reporter IP hash, moderation queue | `reviews.js` |
| SMS safety | `SMS_LIVE=1` + `SMS_ALLOWLIST` guard | `server.js`, `channels/index.js` |
| Container | non-root `node` user, secrets via `env_file`, `.dockerignore` excludes `.env`/DB | `Dockerfile` |

## Review checklist for any change

- **Authn/authz.** Does every new route call `authenticate`/`platformAuth`, or is it intentionally public? Is it owner-only (`requireOwner`)? Is every query scoped by `business_id`? Is cross-tenant access tested?
- **Input.** Is every body field validated? Phone through `normalizePhone`? Persian digits through `latinDigits`? Are lengths bounded?
- **Output.** Does any user text reach `innerHTML`? Do error messages leak existence, as in "this phone has an account"?
- **Abuse.** Is a public or SMS-sending endpoint rate-limited per IP *and* per subject (phone)?
- **Money.** Can the client influence an amount, a booking id or a status? Only the server's stored values count.
- **Secrets.**
  - Nothing new in code, tests, logs or docs. Only `.env.example` names, with empty values.
  - Never print `.env` values in chat or tool output.
- **Privacy.**
  - Phone numbers are personal data. Don't log them beyond what is needed (the SMS log is accepted).
  - Store reporter IPs as salted hashes (`REPORT_SALT`), never raw.
- **Dependencies.** The zero-dependency policy is also a supply-chain control. Adding a package needs approval.

## Known gaps (track them; fix only with approval when they change behaviour)

- **Limiters and the OTP pepper are in memory.** They reset on restart and are not shared across instances. Set a stable `OTP_PEPPER` in production.
- **No CSP header yet.** Pages use inline module scripts, so a CSP needs a nonce or a hash plan.
- **No password reset flow.** Panel OTP login is the recovery path.
- **The staff role is coarse.** There is no audit log of panel actions yet (the AI phase requires tool-call logging).
- **Iranian shared mobile IPs** make per-IP limits blunt. The per-phone limits are the real guard.

## Incident handling

- **A key leaked** (in chat, a commit or a log): tell the user immediately and recommend rotating it in the provider panel and restricting it by IP. Do not try to "use it up" or test it.
- **A suspected vulnerability:** write a failing test that demonstrates it, propose the fix, and get approval if the fix changes behaviour visible to users or production config.
- **Never weaken a control to make a test pass.**
