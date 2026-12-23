---
name: nobatyar-integrations
description: API design and third-party integrations for Nobatyar — Kavenegar SMS/OTP, Zarinpal payment gateway (v4, sandbox), Neshan maps with OSM fallback, WhatsApp links, and future channels (Bale, Eitaa, Telegram, a second Iranian gateway, international providers). Use when touching src/channels/, src/payments/, map config, provider env vars, callbacks/webhooks, provider error codes, or designing a public/panel REST endpoint contract. New providers or credential changes require user approval.
argument-hint: "[provider or endpoint]"
---

# API & integrations — Nobatyar

Provider contracts and error codes are in [references/providers.md](references/providers.md).

## Pattern: adapter behind an interface, built from env, injected

- **SMS and messaging channels.** An adapter has `send({to, body}) → {ok, id?, error?}` and, optionally, `sendOtp({to, code, body})`.
  - `makeKavenegarAdapter({apiKey, sender, otpTemplate, fetchImpl})`.
  - `makeConsoleAdapter(name)` is a dry run that logs only.
  - `restrictTo(adapter, allowlist)` is the testing guard.
  - `smsFromEnv()` in `server.js` returns real Kavenegar **only if `KAVENEGAR_API_KEY` and `SMS_LIVE=1` are both set**.
- **Payment gateway.** `{name, request({amountRial, description, callbackUrl, mobile}), verify({amountRial, authority})}`.
  - `makeZarinpal({merchantId, sandbox, fetchImpl})` and `makeMockGateway` (dev only, **never in production**).
  - Booking code never names a gateway. `payments/service.js` drives it.
- **Map.** `mapConfigFromEnv()` returns `{provider:'neshan', key, maptype, js, css}` or `{provider:'osm'}`. The frontend reads `/api/map-config`.
- **Network rules for every adapter:**
  - `fetchImpl` is injectable, so tests use a mock fetch and never the network.
  - `AbortController` timeout (Kavenegar 10 s, Zarinpal 15 s).
  - Network errors return `{ok:false, error}` instead of throwing.
  - Map provider codes to a readable Persian message.
- **Iran constraints:**
  - Every external service needs a domestic fallback behind the same interface.
  - Callbacks need a public **https** `BASE_URL`.
  - Some providers require IP allowlisting of the server.

## API contract conventions

- **JSON only.** Errors are `{error:'snake_code', message, ...details}` with a correct HTTP status: 400 validation, 401 auth, 403 forbidden/unverified, 404, 409 conflict, 429 rate limit (with `retryAfterSec` when known), 502 provider failure, 503 feature unavailable.
- **Namespaces:**
  - Public: `/api/b/:slug/{info,availability,bookings}`, `/api/discover`, `/api/map-config`, `/api/otp/*`, `/api/reviews/*`.
  - Panel: `/api/admin/*` (HttpOnly session cookie from the pages, or a Bearer token from scripts; cookie writes need a same-site `Origin`).
  - Platform: `/api/platform/*`.
  - Payment redirect: `GET /pay/callback`.
- **Stability.** `/api/discover` and the booking endpoints are contracts the future Next.js pages and AI agents will rely on. Make additive changes only. A breaking change needs approval.
- **Payment callbacks:**
  - Idempotent: `handleCallback` returns `again` for repeat calls, and Zarinpal code 101 counts as "already verified".
  - Look up the payment by `authority`.
  - Verify with the stored amount.
  - Redirect to `/m/:id?t=…&pay=…` with `cache-control: no-store`.

## Adding or changing an integration

1. **Ask the user first.** Name the provider, why it is needed, cost, data shared, credentials needed, and the fallback.
2. Write the adapter with an injected fetch, a timeout and a normalised result.
3. Wire it in `main()` from env only. Add the variable to `.env.example` with an empty value and a comment. **Never put real values in any committed file.**
4. Add mock-fetch tests: the request shape, success, provider error, network error.
5. Default to dry-run or off when env is missing, and log the mode at startup (the `SMS :`, `Payments :` and `Maps :` lines).
6. Document it in `README.md` and the Blueprint once approved.

## Live calls

Real SMS, a real gateway request or a key test costs money or texts people. Do it only when the user explicitly asks in this session:

- SMS only to numbers the user gave you, with `SMS_ALLOWLIST` set.
- The Zarinpal sandbox before live.
- Never print or echo API keys. Refer to them as "the key in `.env`".
