---
name: nobatyar-product-requirements
description: Product management and requirements engineering for Nobatyar (نوبت‌یار). Use when turning an idea or request into a scoped feature spec, user stories, acceptance criteria or a phase/gate decision; when prioritising against the Blueprint roadmap (phases 1-5); or when the user asks "what's left", "what should we build next", "write a spec/PRD", "نیازمندی", "سند", "فاز بعدی". Not for writing code.
argument-hint: "[feature or question]"
---

# Product & requirements — Nobatyar

The Blueprint (https://claude.ai/artifact/UYz7bCAqzgkG8i5LEEwuNv) is the approved product plan. Every requirement must trace
back to it or be flagged as a proposed change to it.

## Product frame (from the Blueprint)

- **Market:** beauty and clinics in Iran first (salon, nails, hair, skin, aesthetic clinic). Expand to other markets later. The data model is multi-industry from day one.
- **Customer experience:** a marketplace in the style of Fresha/Airbnb. Discovery, then profile, then booking in three steps. The AI assistant comes later (phase 3).
- **AI:** answers and suggests only. Any booking or payment needs explicit customer confirmation and goes through the booking engine.
- **Principles:**
  - Mobile-first (PWA), Persian RTL, Persian digits and the Jalali calendar.
  - Fast on weak connections.
  - One main decision per screen.
- **Business panel:** Linear-style, compact. It shows "today, my money, who hasn't come back".
- **Product DNA:** take one pattern from each reference, not the whole product.
  - Fresha: discovery and profile.
  - Airbnb: price on map pins.
  - Booksy: mobile-first.
  - Square: booking and payment as one transaction.
  - Zenoti: filling empty capacity.
  - Mindbody: group classes.
  - Stripe: payments dashboard.
  - Linear: the panel.

## Roadmap gates

Five phases, each with a gate that must pass before the next phase starts.

- **Phase 1, done:**
  - Booking engine, deposits, panel, payments dashboard.
  - Real Kavenegar SMS and OTP.
  - Docker/HTTPS files.
- **Phase 1, still open:** run on a real server with a domain, Zarinpal sandbox test, PostgreSQL.
- **Phase 2, built early:** discovery, map, profile, reviews.
- **Phase 2, open:** photos, composite ranking, PWA.

Check the Blueprint's "وضعیت پیاده‌سازی" and "نقشهٔ راه" sections before claiming status. They change.

## How to write a requirement

1. **Problem and who:** customer, business owner/staff, or platform admin. One sentence.
2. **Blueprint link:** phase, section, decision. If none, mark it "proposed Blueprint change" and stop for approval.
3. **Scope:** in and out. Name the modules touched (`src/*.js`, `public/*.html`) and the new tables or columns, if any.
4. **Acceptance criteria:** Given/When/Then, testable with `node:test`. Include the Persian UI copy and error codes (the `ERR` map in `public/shared.js`).
5. **Non-functional:**
   - Tenant isolation.
   - Rate limits.
   - RTL and Persian digits.
   - Weak network.
   - Privacy: phone numbers, IPs.
6. **Risks and open questions:** list them. Do not resolve business or legal questions yourself (pricing, commission, where deposit money goes).
7. **Size:** S / M / L, and what is the smallest shippable slice.

## Prioritisation rules

- **Gate-blocking work first.** For example: the real server and the Zarinpal sandbox close phase 1.
- **Prefer additive slices** that keep the 60+ tests green over big-bang features.
- **The biggest risk is not technical.** An empty marketplace is. Start with one city and one category, and sell the management tool first.
- **Revenue order:** subscription (phase 1), then marketplace commission (2), then AI add-ons (3). Prices are not decided. Never invent them.

## Output

A short spec in the user's language (Persian by default). Use tables for scope and criteria. If the user wants it recorded,
add it as a tab or section in the Blueprint doc. Update existing status facts as plain edits. Rewording someone else's
text goes in as suggestions.
