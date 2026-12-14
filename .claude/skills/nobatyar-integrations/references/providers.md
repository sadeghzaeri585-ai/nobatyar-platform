# Provider reference (as implemented, 2026-12-04)

Values in `.env` are secrets. This file names the variables only.

## Kavenegar (SMS / OTP): `src/channels/kavenegar.js`

- **Endpoint:** `POST https://api.kavenegar.com/v1/{API_KEY}/{method}.json`, form-encoded, 10 s timeout.
  - `sms/send`: `receptor` (09…), `message`, and `sender` (the line without +98, for example a 2000… line).
  - `verify/lookup`: `receptor`, `token` (the code), `template`. Used when `KAVENEGAR_OTP_TEMPLATE` is set. It is the dedicated OTP route and also reaches numbers that block advertising lines. Recommended for launch.
- **Success** is `return.status === 200`, and the id is `entries[0].messageid`.
- **Common codes** (`HINTS`):
  - 401 inactive account
  - 403 invalid key
  - 407 no access to the line or operation
  - 411 bad receptor
  - 412 bad sender line
  - 416 server IP not allowed for the key
  - 418 insufficient credit
- **Env:**
  - `KAVENEGAR_API_KEY`, `KAVENEGAR_SENDER`, `KAVENEGAR_OTP_TEMPLATE`.
  - `SMS_LIVE=1` is required for real sends.
  - `SMS_ALLOWLIST` is a comma-separated testing guard.
- **Status:** a real send was confirmed on 2026-12-04. Launch tasks:
  - Approve the verify template.
  - Restrict the key to the server IP.
  - Watch the account expiry and credit.

## OTP: `src/otp.js` (uses the SMS adapter)

- **Rules:**
  - 5 digits, valid for 2 minutes, at most 5 tries.
  - Resend after 60 s. At most 5 codes per phone per hour.
  - Per-IP limits: 30 requests per hour, 60 verifies per 10 minutes.
- **Storage:** an HMAC with `OTP_PEPPER`; a random one is generated per process if unset.
- **Purposes:** `booking` and `panel_login`. For an unknown phone, `panel_login` gives the same answer but sends no SMS (no account enumeration).
- **Endpoints:**
  - `POST /api/otp/request`
  - `POST /api/otp/verify`, which returns `{proof, expiresInSec:900}`
  - `POST /api/auth/otp`
  - The booking POST requires `phoneProof` when `BOOKING_OTP` is not `0`.
- **WebOTP line** `@host #code` is added only when `BASE_URL` is https.

## Zarinpal (deposits): `src/payments/zarinpal.js` + `service.js`

- **API v4:**
  - Hosts: `payment.zarinpal.com` (live) and `sandbox.zarinpal.com`.
  - Request: `/pg/v4/payment/request.json`, which returns `data.code 100` and an `authority`. The customer pays at `/pg/StartPay/{authority}`.
  - Verify: `/pg/v4/payment/verify.json`. Code `100` means verified now and `101` means verified earlier; both count as success.
- **Amounts** are sent in **rial**, which is toman ×10. The minimum is 1,000 toman. Deposits are rounded to whole 1,000 toman.
- **Flow:**
  1. `startPayment` stores the `payments` row (pending). The booking has `pay_status='pending'`.
  2. `GET /pay/callback?Authority&Status` runs `handleCallback`.
  3. Verify with the stored amount, then `markPaid` inside `tx`.
  - A network error on verify leaves the payment pending so the customer can retry.
- **Holds:** `expirePending` cancels unpaid holds after 15 minutes.
- **Env:**
  - `ZARINPAL_MERCHANT_ID` (36 characters) and `ZARINPAL_SANDBOX=1`.
  - `PAYMENT_MODE=mock` is dev only.
  - A public https `BASE_URL` is required.
- **Status:** tested only against mocked fetch so far. The sandbox test is the open phase-1 gate. There is no refund API yet (planned: `refund()` plus a second Iranian gateway).

## Neshan / OSM maps: `server.js` `mapConfigFromEnv` + `public/map.js`

- **Env:** `NESHAN_MAP_KEY` (a *web* key, sent to the browser by design), `NESHAN_MAPTYPE` (default `dreamy`), `NESHAN_SDK_URL`.
- **SDK:** the Neshan Leaflet SDK 1.4.0. Without a key, the map is OSM via Leaflet.
- **Key restriction:** if the key is limited to a domain, add the production domain in the Neshan panel.

## WhatsApp

- `whatsappLink(number, text)` builds a `wa.me` deep link. No API is used: the business keeps its own WhatsApp.

## Bale / Eitaa / Telegram

- Console adapters only (dry-run). Real bots plug into `channels/` with the same `send()` contract, after approval.
