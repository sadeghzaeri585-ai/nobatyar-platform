---
name: nobatyar-frontend
description: Frontend engineering for Nobatyar's pages in public/ (book.html, discover.html, panel.html, manage.html, platform.html, shared.js, shared.css, map.js). Use when building or changing page behaviour, forms, API calls from the browser, the booking flow, OTP input, the panel tabs, the Neshan/OSM map, Persian digits or Jalali dates. Vanilla ES modules, no framework, no build step.
argument-hint: "[page or component]"
---

# Frontend — Nobatyar

## Stack

- **Plain HTML with `<script type="module">`.** Import helpers from `/assets/shared.js` and styles from `/assets/shared.css`. There is no bundler, no framework and no npm.
- **Serving.** `server.js` serves the files from a fixed allowlist (`FILES` and `PAGES`).
  - A new page or asset needs an entry there. That is a backend change.
  - Pages get `cache-control: no-cache`, `nosniff` and `no-referrer`.
- **The design-reference `*.html` files (in the parent folder `E:\Nobatyar`, not in this repo) are references only.** They are not served and not connected. Port ideas from them; do not edit them as product code.

## shared.js helpers (use them, don't re-invent)

- **`h(tag, attrs, ...kids)`** builds DOM. Text always goes through text nodes. **Never use `innerHTML` with data.** That is the XSS rule. `$` is a querySelector shorthand.
- **`api(path, {method, body, token})`** returns JSON or throws an `Error`.
  - The thrown error carries `.code`, `.status` and extra fields like `retryAfterSec` and `triesLeft`.
  - Show messages with `errText(e)`, which uses the `ERR` map (code → Persian). Add new codes to `ERR`.
- **Numbers and dates.**
  - `fa(n)` and `toman(n)` format numbers. `faDigits` and `latinDigits` convert digits. Inputs accept Persian digits, so convert them with `latinDigits` before sending.
  - `jalali(ymd)`, `jalaliShort`, `jdate` give Jalali display through `Intl` `fa-IR-u-ca-persian`.
  - `todayIn(tz)`, `timeIn(iso, tz)` and `addDays` work in the business timezone, not the browser's.
- **Ratings.** `stars(n)` for accessible display, `starInput()` for a native radio group, `avg1`.
- **Maps.** `map.js`: `loadMap()` reads `/api/map-config`. With a key it loads the Neshan SDK; without one it uses OSM (Leaflet). It also exports `nodeMarker` and `locate`. Map containers are `direction:ltr` inside the RTL page.

## Page patterns

- **`book.html` (customer booking, Fresha-style).**
  - Flow: service → staff ("فرقی ندارد") → day/slot → name and phone.
  - If `info.otpRequired`, the phone is verified first: `/api/otp/request`, then `/api/otp/verify`, which returns `phoneProof`. The booking POST carries `phoneProof`.
  - WebOTP via `navigator.credentials` on https.
  - `setGo()` keeps the three CTA labels in sync.
- **`panel.html` (owner panel, Linear-style).**
  - Session in an HttpOnly `ny_sess` cookie (login sends `X-Session: cookie`; the page never sees or stores a token). On 401 show the login. Login by password or SMS code (`/api/auth/otp`). The platform page uses its own `ny_admin` cookie (path `/api/platform`).
  - Sections: bookings of the day, services, staff, customers, payments (Stripe-style), reviews, settings. Read the file for the current structure before editing.
  - Refresh dependent widgets after a mutation, for example `rkpisRefresh` after a review reply.
- **`discover.html`.** List and map views, radius or bounds search, category chips.
- **`manage.html`.** The customer's cancel or reschedule page, using the booking token.

## Rules

- **RTL Persian everywhere** (`dir="rtl"`, `lang="fa"`). Phone and code inputs use `class="ltr"` and `inputmode="numeric"`. OTP inputs use `autocomplete="one-time-code"` and `class="otp"`.
- **Async UI.**
  - Disable the button while a request is in flight. Capture `e.currentTarget` before the first `await`, because it is null afterwards.
  - Every async path has loading, error and empty states.
- **Accessibility.**
  - Touch targets are 44px or more. Keep the visible focus (`:focus-visible`).
  - Use `aria-live` for status messages. Use real labels and native controls.
- **Weak networks.** No heavy libraries. Lazy-load the map. Keep pages small.
- **Never put secrets in the frontend.** The Neshan *web* key is public by design and comes from `/api/map-config`, never hard-coded.

## Verify

- Run `npm test`. `test/pages.test.js` checks that pages are served.
- Then run `npm run demo` and exercise the flow in the browser pane on mobile and desktop widths, with no console errors.
- For visual and design decisions, use `nobatyar-ui-ux`.
