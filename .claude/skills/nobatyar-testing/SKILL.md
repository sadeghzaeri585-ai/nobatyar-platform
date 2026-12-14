---
name: nobatyar-testing
description: Quality assurance and automated testing for Nobatyar with node:test (no Jest/Mocha, no dependencies). Use when writing or fixing tests in test/, adding coverage for a new endpoint/migration/integration, reproducing a bug with a failing test, testing time-dependent logic, mocking Kavenegar/Zarinpal fetch, HTTP-level tests against createApp, or running the suite before declaring work done ("تست", "npm test", "regression").
argument-hint: "[module or bug]"
---

# QA & testing — Nobatyar

## Run

From the repository root:

- `npm test` runs `node --test test/*.test.js`. The whole suite must pass, and it takes about 4 s. It currently has 62 tests.
- To run one file: `node --disable-warning=ExperimentalWarning --test test/otp.test.js`.
- A change is not done until the full suite is green. Report the pass count.

## Patterns already used (copy them)

- **In-memory DB:** `const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');`. The seeded business slug is `leila`.
- **Controlled clock.** Pass `now` to functions, or `createApp({ db, now: () => t })`, and move `t` forward to test expiry: OTP TTL, proof TTL, holds, review windows. Never `sleep`.
- **HTTP tests:**

  ```js
  const app = createApp({ db, now: () => now, adapters: { ...defaultAdapters(), sms }, limits: { otpSend: 2 } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { /* fetch(base + '/api/…') */ } finally { app.server.close(); }
  ```

  Lower rate limits through `limits` instead of looping hundreds of times.
- **Fake adapters.** A capturing SMS adapter records `{to, body, code}` so a test can read the OTP (`s.sms.last()` in `otp.test.js`). Use `makeMockGateway` or a fake `{name, request, verify}` for payments.
- **Mock fetch for providers.** Pass `fetchImpl` to `makeKavenegarAdapter` or `makeZarinpal`, then assert the URL, method and body, and map success, provider error and network error. **Tests never hit the network.**
- **Silence expected logs.** Swap `console.log` inside `try/finally`, as the allowlist test does. `NODE_ENV=test` already mutes the OTP dry-run log.
- **Migration tests.** Create the old schema by hand, insert rows, `openDb(path)`, assert new columns and kept rows, then re-open.
- **Process tests** (`deploy.test.js`): spawn `src/server.js` with an env and a random port, wait for the "on :port" line, call `/api/health`, then stop it. Windows can't deliver a catchable SIGTERM to a child, so guard OS-specific asserts.
- **Temp files** go in `mkdtempSync(join(tmpdir(), 'nby-…'))`, removed in `finally`.

## What every change needs

| Change | Minimum tests |
|---|---|
| New endpoint | happy path over HTTP; validation error code; auth required; **cross-tenant access denied**; rate limit if public |
| Booking/availability rule | slot appears or disappears correctly; conflict (409) on overlap; timezone edge (Tehran, day boundary) |
| Migration | old DB opens and keeps data; idempotent re-open |
| Integration adapter | request shape; success; provider error → readable message; network error → `{ok:false}` |
| Security fix | a test that failed before the fix |
| Frontend-only change | `pages.test.js` still serves the page; then a manual browser check (`npm run demo`, port 3001) |

## Rules

- **Test behaviour through public functions or HTTP, not internals.**
- **Keep tests deterministic.** Fixed `NOW`, no real time, no network, no reliance on test order.
- **Never delete or weaken an existing test to make a change pass.** If a test encodes an old decision, ask the user.
- **Assert error `code`s**, not English messages.
- **Persian strings in fixtures are fine and encouraged:** names, Persian digits in phone input.

## Manual QA (when UI changed)

1. Run `npm run demo`. It is seeded, OTP is on, and SMS is dry-run, so the code appears in the server log.
2. Open the demo in the browser pane, at mobile and desktop widths.
3. Walk through the flow: discover, book (with OTP), manage the booking, panel login (password and code), reply to a review.
4. There should be no console errors. RTL and Persian digits should look right. Focus should stay visible.
