---
name: nobatyar-code-review
description: Code review and refactoring for Nobatyar. Use when reviewing a diff or a module, preparing a change for commit, cleaning up duplication, splitting a large file (server.js router, panel.html, book.html), or doing a behaviour-preserving refactor. Applies Nobatyar's conventions (zero dependencies, createApp injection, AppError codes, tenant scoping, tests green) and keeps refactors separate from behaviour changes.
argument-hint: "[file, diff or module]"
---

# Code review & refactoring — Nobatyar

## Review order (stop at the first blocker)

1. **Correctness.** Does it do what the requirement says, including edge cases?
   - Timezone and day boundaries (`Asia/Tehran`).
   - Persian digit input.
   - An empty or cancelled state.
   - Concurrency, meaning a double booking.
2. **Safety.**
   - Tenant scoping.
   - Auth on new routes.
   - No `innerHTML` with data.
   - Prepared SQL.
   - No secrets.
   - Rate limits on public and SMS endpoints. Use the `nobatyar-security` checklist for anything sensitive.
3. **Money and bookings.** Do changes go only through the engine (`booking.js`, `availability.js`, `payments/service.js`)? Is the stored amount the one verified?
4. **Tests.** Is new behaviour covered, including a cross-tenant denial and the error codes? Does `npm test` pass? (See `nobatyar-testing`.)
5. **Conventions.**
   - No new npm dependency.
   - Providers are injected through `createApp` and built from env only in `main()`.
   - Errors are `AppError` with snake_case codes, plus Persian text in `ERR`.
   - Functions take `now`.
   - Times are UTC ms.
6. **Readability.**
   - Clear names.
   - Small functions.
   - Comments explain *why*, as the existing code does.
   - No dead code or debug logs.

Report findings ranked by severity (blocker / should-fix / nit). Each finding gives the file:line, a concrete failure scenario and a suggested fix. Don't pad the report with style nits when there are real issues.

## Refactoring rules

- **Behaviour-preserving only.** A refactor commit changes no behaviour, and tests stay green before and after. Never mix it with a feature or fix.
- **Get a safety net first.** If the code you are refactoring has no test, add a characterisation test before moving anything.
- **Keep public contracts.** The API paths and JSON shapes, the `createApp` options, and the exported function signatures used by tests are contracts.
- **Grow, don't rewrite.** Extract modules the way the code already does (`discover.js`, `reviews.js`, `otp.js`). Do not introduce frameworks, classes-everywhere or new layers "for later".
- **Candidate refactors (ask before large ones):**
  - Split the long `handle()` router in `server.js` into per-area route functions. The area boundaries are already there.
  - Move page scripts out of `panel.html`/`book.html` into `public/*.js` modules. This needs `FILES` allowlist entries.
  - JSDoc types plus `checkJs`. This is the Blueprint's TypeScript step 1, so get approval before turning it on.
- **Large means:** many files, a route or contract move, or a schema touch. Propose a plan and get the user's OK first.

## Out of scope

- The design-reference `*.html` files in the repo root.
- Unrelated modules touched "while here". Mention them as follow-ups instead.
