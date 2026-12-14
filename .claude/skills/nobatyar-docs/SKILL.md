---
name: nobatyar-docs
description: Documentation management for Nobatyar — keeping the Product & Technical Blueprint doc (implementation status, roadmap, decision tables, per-feature implementation-report tabs), README.md, DEPLOY.md, .env.example, code comments and the skills README accurate after changes. Use after finishing a feature or decision, when the user asks to "update the document/سند/Blueprint", write an implementation report, document an API or env var, or reconcile stale docs with the code.
argument-hint: "[what changed]"
---

# Documentation — Nobatyar

## Where things are documented

| Doc | Language | Holds | Update when |
|---|---|---|---|
| Blueprint (https://claude.ai/artifact/UYz7bCAqzgkG8i5LEEwuNv) | Persian | decisions, code audit table, implementation status, migration path, data model, AI layer, roadmap status, risks and open questions; one "گزارش پیاده‌سازی: …" tab per major feature | a feature ships, a decision is made, status changes |
| `README.md` | Persian | what the backend does, API list, SMS and payments setup, what's missing | an endpoint, setup step or limitation changes |
| `DEPLOY.md` | Persian | server deployment, backups, launch checklist | Docker, Caddy, env or backup behaviour changes |
| `.env.example` | English comments | every env var, with empty or safe values | a new variable is added |
| `CLAUDE.md` (repo root) | English | rules for Claude, approval gates, commands | the stack, commands or gates change |
| `.claude/skills/README.md` | English | the skill catalogue | a skill is added, removed or renamed |
| Code comments | English | *why*, not what | non-obvious logic (locks, security choices) |

## Blueprint editing rules

- Edit it with the docs connector tools (load the docs skill or guide first).
  - Main tab: "Tab 1". Report tabs are named `گزارش پیاده‌سازی: <feature>`.
  - Re-read before editing (`sinceRev`), because others may have edited it.
- **Plain edits:** exact fact or status updates (test count, "done", dates) and new content (a new report tab or section).
- **Suggestions:** rewording existing prose someone wrote. The doc is in suggestion mode for rewrites.
- **Never overwrite someone else's newer text.** On `guard_mismatch`, re-read and adapt.
- **A report tab includes:**
  - Status and date.
  - What was built.
  - Rules and limits (table).
  - Data (tables and columns).
  - API (table).
  - Config (env names only, **never values**).
  - Issues fixed during real tests.
  - A pre-launch checklist.
  - What's deferred.
- Keep status claims honest: say "tested with a mocked fetch" versus "tested live", and "files ready" versus "running on a server".

## Writing style

- **Persian for user-facing docs.** Short sentences, tables for structured facts, Persian digits in prose. Code, paths and env names stay in Latin, inside backticks.
- **Facts must match the code.** Check counts (tests, tables, limits) by running or reading, not from memory.
- **No secrets anywhere:** no keys, merchant ids, real customer phone numbers, or server IPs that the user hasn't asked to publish.

## After every shipped change (checklist)

1. Did tests pass? Update the test count wherever it is quoted (Blueprint status, report tab).
2. Is there a new endpoint or env var? Update README and `.env.example`.
3. Did deploy behaviour change? Update DEPLOY.md.
4. Did a feature move phase status? Update the Blueprint's implementation status, roadmap status and code audit table rows.
5. Was a decision taken? Add it to the Blueprint decision table and tick the open question if one is resolved.
