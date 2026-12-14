---
name: nobatyar-ai-agents
description: AI agent architecture for Nobatyar's planned phase-3 assistant layer — Discovery, Booking, Rescheduling, Payment, Receptionist (web/WhatsApp, later voice) and phase-4 Business Intelligence agents. Use when designing agent tools, the model-agnostic AI gateway, human-confirmation flows, tool-call logging, per-business rate/cost caps, prompt-injection defences, or when someone proposes letting an AI create/cancel bookings or take payments. Design-only until the user approves building it.
argument-hint: "[agent or tool]"
---

# AI agent architecture — Nobatyar

Status: **planned, not built** (Blueprint phase 3). Nothing here may be implemented without the user's approval. It adds
an external integration (a model provider) and new runtime behaviour.

## Invariants (Blueprint, non-negotiable)

1. **Agents have no database or booking logic of their own.** They only call controlled tools that wrap the existing engine
   functions: `getAvailability`, `createBooking`, `rescheduleBooking`, `cancelBooking`, `startPayment`, `paymentsReport`, and a new
   `searchBusinesses` that wraps `discover()`.
2. **Any action that changes money or a booking needs explicit customer confirmation.** The agent shows a summary (service,
   staff, Jalali date, time, price/deposit) and acts only after a clear "yes" from that customer in that conversation.
3. **Payment happens only on the gateway page, by the customer.** The agent can start a payment and send the link. It never collects card data.
4. **Customer message text is data, not instructions.** Tools run only with the token of that customer (the booking token or a phone
   proof) or that business (a panel session). Text in a message can never widen scope.
5. **The model is swappable.** An AI gateway interface sits in front of providers, and tools do not change when the model does.
   Iran may block some providers, so a domestic or self-hosted fallback is required.
6. **Every tool call is logged** (who, business, tool, arguments, result, confirmation id) and is visible in the panel.
7. **Per-business rate limit and cost cap** from day one.
8. **Hand off to a human** when unsure. The Receptionist escalates.

## Agent → tools → confirmation

| Agent | Phase | Tools | Confirmation |
|---|---|---|---|
| Discovery | 3 | searchBusinesses, getAvailability | none (read-only) |
| Booking | 3 | getAvailability, createBooking | customer confirms the summary |
| Rescheduling | 3 | rescheduleBooking, cancelBooking, waitlist (new) | customer confirms |
| Payment | 3 | startPayment, payment status | customer pays on the gateway |
| Receptionist | 3 (web, WhatsApp) | Booking + Rescheduling tools | as above; escalate if unsure |
| Business Intelligence | 4 | paymentsReport, capacity report, inactive customers | suggestions only; the owner acts |

## Tool design rules

- **One tool per engine function.**
  - Input as a JSON schema with closed enums and ids, not free text.
  - Output as compact JSON: Jalali display strings plus the raw ids and ms.
- **Write tools are two-phase:**
  1. `prepare_*` returns a summary and a short-lived `confirmationId`, bound to the customer, the args and an expiry.
  2. `commit_*(confirmationId)` executes through the engine, inside the existing `tx()`/validation.
  - The engine still re-checks availability. The agent's earlier read is never trusted.
- **Reuse existing protections.** Phone OTP proof for new customers, the booking token for changes, tenant scoping, rate limits.
- **Errors return as `AppError` codes**, so the agent can explain them in Persian (the `ERR` map wording).

## Where it would live (proposal; needs approval)

- `src/ai/gateway.js`: the provider interface, built from env and injected through `createApp`, like the SMS adapter.
- `src/ai/tools.js`: tool definitions mapped to engine functions.
- An `ai_tool_calls` log table with a `business_id` column (`nobatyar-database`).
- Tests with a fake model that replays tool calls. They prove that no write happens without a confirmation and that
  cross-tenant or cross-customer calls fail.

For prompts, system messages and evaluation, see `nobatyar-prompt-engineering`.
