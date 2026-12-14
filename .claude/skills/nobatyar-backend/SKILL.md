---
name: nobatyar-backend
description: Backend engineering in src/ (Node 22 ES modules, node:http router in server.js, node:sqlite, zero dependencies). Use when adding or changing an API endpoint, booking/availability logic, panel (admin.js) features, OTP, reviews, discovery, notifications, payments service code, or fixing a server bug. Covers the createApp pattern, AppError, tenant scoping, transactions, rate limits and Persian input handling.
argument-hint: "[endpoint or module]"
---

# Backend — Nobatyar

## Conventions that already exist (follow them)

- **No dependencies.** Use `node:*` built-ins and global `fetch`. Do not add packages. That is an architecture decision (see `nobatyar-architecture`).
- **Routing.** `createApp()` in `src/server.js` has one `handle(req,res)` that matches `req.method` and `parts = url.pathname.split('/')`.
  - Keep routes thin. Logic lives in a module function `(db, user|input, body, now)` that returns plain JSON.
  - Use `send(status, data)`.
- **Errors.** `throw new AppError(status, code, message, details?)`, or the helpers `bad / notFound / conflict / forbidden` from `src/errors.js`.
  - `code` is a stable snake_case key that the frontend maps to Persian text in `public/shared.js` `ERR`.
  - Add the Persian text there when you add a code.
  - Never leak stack traces. The router turns unknown errors into `500 server_error`.
- **Time.**
  - Functions take `now` (ms) as a parameter. `createApp` has `now = () => Date.now()`, so tests can control the clock.
  - Store UTC ms (`*_ms` columns). Convert with `time.js` (`localToUtcMs`, `utcMsToLocal`, `weekdayOf`) using the business `timezone` (default `Asia/Tehran`).
- **Transactions.** Wrap anything that checks then writes a slot in `tx(db, fn)` (`BEGIN IMMEDIATE`). This is what prevents double booking.
  - If you must commit a side effect before throwing, decide inside and throw after `COMMIT`. See `verifyOtp` in `otp.js`.
- **Tenant isolation.**
  - Every panel query has `WHERE … business_id = ?` with `user.businessId` from `authenticate()`.
  - On update or delete, also match `business_id`. A missing row means 404, never another tenant's data.
  - `requireOwner(user)` guards owner-only actions. `staff` has a reduced role.
- **Auth.**
  - Panel: `Authorization: Bearer <64 hex>`, and `sessions.token_hash = sha(token)`.
  - Platform admins: separate tables and `platformAuth`.
  - Customers manage bookings with the per-booking `token` and do not have accounts yet.
- **Input.**
  - Normalise phones with `normalizePhone(latinDigits(x))`, which returns `+98…`.
  - Run Persian and Arabic digits through `latinDigits`.
  - Search text goes through `faNorm` (SQL function `fa_norm`).
  - Validate everything from `body`. `readJson` caps the body at 100 kB and returns `{}` on bad JSON.
- **Rate limits.**
  - `makeRateLimit(max, windowMs).hit(ip, now)` for public endpoints.
  - `makeLimiter()` for failed logins.
  - Get the IP with `clientIp(req, trustProxy)` and never read `req.socket.remoteAddress` directly. Behind Caddy, `TRUST_PROXY=1`.
  - Make new limits overridable through `createApp({ limits })` so tests can lower them.
- **Notifications.**
  - Go through `notifier.js` → `adapters[channel].send({to, body})`, with Persian text from `messages.js`.
  - Every send is recorded in `notifications`. OTP rows never contain the code.
- **Payments.**
  - Use only `payments/service.js` (`startPayment`, `handleCallback`, `expirePending`).
  - Verify with the amount stored at request time, in rial, which is toman ×10.
  - The pending slot is held for 15 minutes.
- **Feature flags.** Constructor options such as `bookingOtp` and `trustProxy`, read from env only in `main()`.

## Adding an endpoint (checklist)

1. Write the module function, with input validation and `AppError` codes.
2. Add the route in `server.js`, in the right section: public `/api/b/:slug/…`, panel `/api/admin/…`, or platform `/api/platform/…`.
3. Auth and scope. Add a rate limit if it is public or sends SMS.
4. Add a test in `test/*.test.js` that exercises it over HTTP or through the function. See `nobatyar-testing`.
5. If the frontend needs it, add an `ERR` entry and update the page (`nobatyar-frontend`).
6. If the API contract changed, add a line to `README.md` under "API".

## Must ask the user first

- A new table or column beyond an additive migration, or any destructive one (`nobatyar-database`).
- A new provider or endpoint (`nobatyar-integrations`).
- Changes to auth or session semantics.
- Changes to deposit or refund money rules.
- Anything that alters production env behaviour.

## Verify

Run `npm test` from the repository root. All tests must pass. For a UI-visible change, also run `npm run demo` (port 3001) and check it in the browser.
