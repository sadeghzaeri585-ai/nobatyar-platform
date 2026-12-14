---
name: nobatyar-ui-ux
description: UI/UX design for Nobatyar — the customer marketplace (Fresha/Airbnb-style discovery, profile, three-step booking) and the business panel (Linear-style, Stripe-style payments). Use when designing or restyling a screen, choosing layout/colour/typography, writing Persian UI copy, designing empty/error/loading states, mobile-first RTL layouts, accessibility (WCAG), or turning a root design-reference HTML (landing.html, nearby.html, salon-platform.html…) into a real page. For wiring code, pair with nobatyar-frontend.
argument-hint: "[screen or flow]"
---

# UI/UX — Nobatyar

## Experience principles (Blueprint)

- **Mobile-first, PWA later.** Design at 375 px first, then widen (`.w` = 760 px, `.w.wide` = 1040 px).
- **Persian RTL** with Persian digits and the Jalali calendar. Keep LTR-ready: use logical properties (`margin-inline-start`, `text-align:start`).
- **One main decision per screen.** Fast on weak connections, so no heavy images or libraries.
- **The customer starts with discovery, not a calendar.** "امروز به چه خدمتی نیاز داری؟", then a confirmed booking in three steps.
- **The customer side and the business panel look different but share one design system.**
  - Panel: Linear-style. Compact, keyboard shortcuts, no decoration, dark mode.
  - Payments: Stripe-style. Clear status chips and comparisons with the previous period.
- **Product DNA.** Take one pattern from each reference, not the whole look:
  - Fresha: profile and frictionless booking.
  - Airbnb: price on map pins, image cards, trust signals (rating and review count).
  - Booksy: mobile-first and staff portfolio.
  - Square: booking plus deposit as one step.

## Design system (in `public/shared.css`; extend it, don't fork it)

- **Tokens:**
  - Colours: `--bg --surf --ink --mute --line --acc --acc-t --pop --soft --deep --ok --bad`.
  - Motion: `--ease`. Shadows: `--sh1 --sh2`.
  - Teal accent `#0B706F` and rose pop `#B5446E`. A dark theme comes from `prefers-color-scheme`.
  - Use tokens, never raw hex, in new CSS.
- **Type:** Vazirmatn, falling back to system-ui and Tahoma, at 16px/1.8. `h1` uses `clamp()` at weight 900.
- **Components:** `.card` (radius 24), `.btn` (48px; `.g` ghost, `.sm`, `.bad`), `.chip[aria-pressed]` (44px), inputs (48px, radius 14), `.tag` status, `.stat` KPI tiles, `.steps` with Persian counters, `.msg.err/.ok`, `.otp`, `.stars`.
- **Focus:** a 3px `--pop` outline on `:focus-visible`. Never remove it.

## Copy (Persian)

- Short, polite, active voice, شما.
- Buttons say the action ("رزرو نوبت", "ارسال کد"). Errors say what to do next.
- Every error code has Persian text in `shared.js` `ERR`. Never show raw English or codes to users.
- Numbers use Persian digits and تومان. Dates are Jalali, with the weekday.

## States checklist (every screen)

- Loading uses skeletons, not a blank screen.
- Empty states explain and offer the next action.
- Errors are inline next to the field or as a page message (`aria-live`).
- Show the disabled reason. Keep a success confirmation visible.
- Show the OTP countdown and resend timer.
- Show the deposit amount before the redirect to the gateway.

## Accessibility (WCAG 2.1 AA target)

- Contrast of 4.5:1 or more for text. Check both themes.
- Touch targets of 44px or more. Native controls (radio stars, real buttons). Labels on every input.
- Full keyboard path through booking and the panel. Map interactions need a list alternative.
- `lang="fa" dir="rtl"`. Images need meaningful `alt`.

## Process

1. Restate the user goal and the one decision this screen asks for.
2. Sketch the structure: hierarchy, primary CTA, states. Reuse components first.
3. When the user asks for visual options, show 2-3 directions as mockups before coding.
4. Implement through `nobatyar-frontend` conventions, then review in the browser at mobile and desktop widths, in light and dark.

Design-reference files in the parent folder, not in this repo (`landing.html`, `nearby.html`, `onboarding.html`, `salon-platform.html`, `nobat-iran.html`, `admin.html`) are mood and pattern sources only.
