---
name: nobatyar-performance
description: Performance optimisation for Nobatyar — slow API endpoints, SQLite query plans and indexes, availability computation, discovery radius/bounds search, page weight and load time on weak Iranian mobile networks, map loading, timers, and memory of in-process limiters. Use when something is slow, before scaling claims, when adding a hot query, or when deciding whether SQLite/single-process still fits ("کند", "سرعت", "performance", "load").
argument-hint: "[endpoint, page or symptom]"
---

# Performance — Nobatyar

## Measure first

- **Never optimise without a number.** Record the before and after for the same input.
- **API:** time it with a tiny `node:` script against `createApp` on a seeded DB, or use `curl -w '%{time_total}'` against `npm run demo`. Use realistic data: many businesses for discovery, a full week for availability.
- **SQL:** run `EXPLAIN QUERY PLAN <query>` on a populated DB and look for `SCAN` on large tables in hot paths.
- **Pages:** check transfer size and requests in the browser pane's network log, with a throttled mobile profile in mind.
- **Do not add profilers or benchmark packages.** `performance.now()`, `node --cpu-prof` and `--heap-prof` are built in.

## Known hot paths

| Path | Where | Notes |
|---|---|---|
| Availability | `availability.js` `getAvailability` | loops slots × eligible staff × existing bookings. Uses `ix_bookings_staff_time`. Keep the per-day query count constant |
| Booking create | `booking.js` in `tx()` | `BEGIN IMMEDIATE` serialises writers, so keep the transaction tiny and fully synchronous |
| Discovery | `discover.js` | bounding box on `ix_businesses_geo(listed,lat,lng)`, then `distanceKm` in JS, plus `fa_norm` text match. Rate-limited to 120/min/IP |
| Reviews | `reviews.js` | rating cache on `businesses.rating_count/rating_sum`. `recomputeRatings` repairs it every 6 h |
| Timers | `server.js` `main()` | reminders and expiry every 60 s, ratings every 6 h, backup every 24 h. All in-process |
| Static | `server.js` `staticFile` | `readFileSync` on each request with `no-cache`. Fine at current size |

## Guidelines

- **Indexes before code tricks.** Add an index in `migrate()` (`CREATE INDEX IF NOT EXISTS`) for a new filter or sort. Additive indexes are low-risk, but still mention them to the user.
- **Avoid N+1 prepared queries in loops over large sets.** Batch with `IN (...)` or a join. `admin.js` staff hours are fine at salon scale; watch anything marketplace-wide.
- **Persian text search.** `fa_norm()` on a column cannot use an index. Keep the bounding box first so normalisation runs on few rows. Full-text search is a future option.
- **Frontend:**
  - No frameworks. Lazy-load the map SDK only when the map view opens.
  - Debounce map-move searches. Send small JSON.
  - Images, when photos arrive in phase 2: sized thumbnails, `loading="lazy"`, object storage (Blueprint `media`).
- **Compression and HTTP/2/3** come from Caddy (`encode zstd gzip`). Don't re-implement them in Node.

## Scaling limits

Be honest about these:

- **SQLite single-writer and in-memory limiters** mean one app instance. That is fine for phase 1 and one city.
- **The Blueprint path for growth:**
  - PostgreSQL with an exclusion constraint for the booking lock, then PostGIS (GiST + KNN) for discovery.
  - Redis/BullMQ for timers and shared limits.
  - Each of these is an architecture change that **needs user approval** (`nobatyar-architecture`).
- **Caching layers** (in-memory caches, a CDN) also need approval if they change freshness of availability. Availability must never be stale at booking time, because the engine re-checks in `tx()`.

## Done means

You have a before/after number, all tests are green, and nothing about correctness changed.
