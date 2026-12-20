# Nobatyar AAAS — Phase 0: Existing project assessment

19 Dec 2026 · Read-only assessment of commit 4d31b41 · Full version with Persian translation:
[Claude Doc](https://claude.ai/artifact/RQHfgibAM2T3ygStEeNBti)

## Executive summary

Nobatyar should be extended into AAAS (Agent as a Service), not rewritten. The codebase is a small, disciplined modular
monolith (Node 22, zero npm dependencies, SQLite) and all automated tests pass. It already has the parts an agent
platform depends on most: a transactional booking engine, a deposit flow, SMS-code identity, tenant scoping, and a
customer assistant that acts only through controlled tools, with single-use confirmations and an activity log.

It does not have the agent-specific parts: no language model, no business-side agent, no orchestrator or task store,
no machine identity or permission scopes, no MCP, and no messaging channel beyond SMS. It has never run in production,
and Zarinpal has only been tested against a simulator.

| Measure | Value |
| --- | --- |
| Source code (src/) | about 5,500 lines across 34 files |
| Database tables | 26 (SQLite, additive migrations) |
| HTTP routes | about 50, hand-written router in server.js |
| Automated tests | 102 at assessment time; 103 after the F1 fix |
| Language model integrations | none (assistant understanding is rule-based) |
| Production deployment | none yet |

Recommendation: treat the existing assistant as the seed of the Orchestrator and the Reception and Booking agents.
Before agent work, close the Blueprint's Phase 1 gate (live deployment, Zarinpal sandbox test) and fix the P0 findings.

## Findings

| ID | Finding | Severity | Evidence | Status |
| --- | --- | --- | --- | --- |
| F1 | Concurrent payment callbacks were processed twice (duplicate confirmation SMS and reminders) | High | Reproduced | **Fixed** in `src/payments/service.js`, regression test in `test/payments.test.js` |
| F2 | Never run in production; Zarinpal never tested against sandbox or live | High | Read in code | Open |
| F3 | No machine identity: no API keys, service accounts, scopes or revocation for agents | High | Read in code | Open |
| F4 | A payment completed after the 15-minute hold expired is not verified; refund relies on the gateway | Medium | Needs testing | Open (F1 fix now logs the verify-then-expired case) |
| F5 | No refunds of any kind | Medium | Read in code | Open |
| F6 | Public booking has no idempotency key; a retry could book a second staff member | Medium | Needs testing | Open |
| F7 | Single instance only: rate limits, assistant conversations and (if unset) the OTP pepper are in memory; `OTP_PEPPER` missing from `.env.example` | Medium | Read in code | Open |
| F8 | No consent or opt-out records, so CRM and Marketing agents cannot lawfully message customers | Medium | Read in code | Open |
| F9 | Synchronous SQLite blocks the event loop; search computes next free slot for up to 30 results | Low | Needs testing | Open |
| F10 | Booking tokens stored in plain text and compared with `!==` | Low | Read in code | Open |
| F11 | No CI pipeline and no coverage measurement | Low | Read in code | Open |
| F12 | Documentation drift: test counts, merged README, outdated ARCHITECTURE.md | Low | Read in code | Open |

## Reuse map for AAAS

| Existing part | AAAS role | Verdict |
| --- | --- | --- |
| booking.js, availability.js, `tx()` | Booking Agent tools; the only path that writes bookings | Reuse; add holds and idempotency keys |
| `placeBooking()` in server.js | Shared booking entry point for every agent and channel | Reuse; move into its own module |
| assistant/tools.js | First entries of a tool registry | Reuse; add JSON schemas, scopes, registration |
| assistant_confirmations | Approvals and idempotency for Level 2 and 3 actions | Generalise to owner approvals too |
| assistant_events | Agent audit log | Generalise: actor, agent, tool, scope, cost, result |
| assistant/engine.js | Reception Agent and first orchestrator | Reuse; persist state; put a model behind `understand()` |
| assistant/nlu.js, understand.js | Offline / low-cost understanding fallback | Keep |
| search.js v2 | Personal Agent discovery tool | Reuse as is |
| otp.js, phone proofs | Customer identity | Reuse; add a global customer account |
| auth.js sessions and roles | Owner identity for approving agent actions | Reuse; add API keys and scopes |
| reports.js `paymentsReport` | Business Operations Agent tool | Reuse; add capacity reports |
| channels/ adapters | Messaging tools | Reuse the interface; add inbound messages |
| payments/ gateway interface | Payment tools | Reuse; add refund and a second Iranian gateway |

New parts needed: AI gateway, persistent task and approval store, machine identity and scopes, tool registry,
consent records, inbound channels, and a job queue once there is more than one server.

## Decisions needed before Phase 1

1. **Order of work.** Recommended: close the Blueprint Phase 1 gate (live server, Zarinpal sandbox) before deep agent design.
2. **Language model provider.** Some providers are blocked in Iran; design a provider-neutral AI gateway and confirm which providers are reachable from the chosen hosting.
3. **Hosting.** Inside Iran (payment gateway) or split; this decides which models and messaging APIs agents can reach.
4. **First business agent.** Recommended: Reception plus Booking for owners, built from the existing assistant.
