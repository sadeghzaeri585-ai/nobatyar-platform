# Nobatyar Claude Code skills

Project-level skills that teach Claude Code how Nobatyar is actually built: Node 22 with zero dependencies, `node:sqlite`,
vanilla RTL pages, Kavenegar, Zarinpal, Neshan, and Docker with Caddy. They also cover the approved Blueprint.

Rules that apply to *every* task live in [`/CLAUDE.md`](../../CLAUDE.md): stack, non-negotiables, and the approval gates.
Skills hold the task-specific detail and do not repeat those rules.

## Catalogue

| # | Skill | Use it for | Extra files |
|---|---|---|---|
| 1 | `nobatyar-product-requirements` | specs, user stories, acceptance criteria, phase and gate prioritisation | |
| 2 | `nobatyar-architecture` | where code belongs, new dependencies or services, migration path, multi-market design | |
| 3 | `nobatyar-backend` | endpoints, booking/OTP/reviews/discovery logic, `createApp`, `AppError`, tenant scoping | |
| 4 | `nobatyar-frontend` | `public/*.html` behaviour, `shared.js` helpers, booking/OTP flow, map | |
| 5 | `nobatyar-database` | schema, additive `migrate()`, SQL and indexes, backups, PostgreSQL plan | `references/schema.md` |
| 6 | `nobatyar-integrations` | Kavenegar, Zarinpal, Neshan/OSM, channel adapters, API contracts | `references/providers.md` |
| 7 | `nobatyar-ai-agents` | phase-3 agent and tool design, confirmations, AI gateway, logging, cost caps | |
| 8 | `nobatyar-prompt-engineering` | Persian system prompts, tool descriptions, moderation prompts, evals | |
| 9 | `nobatyar-security` | security review, threat models, secrets, OTP abuse, incidents | |
| 10 | `nobatyar-testing` | `node:test` patterns, HTTP tests, mock fetch, controlled clock, manual QA | |
| 11 | `nobatyar-code-review` | diff review order, behaviour-preserving refactors | |
| 12 | `nobatyar-ui-ux` | screens, design tokens in `shared.css`, Persian copy, states, WCAG | |
| 13 | `nobatyar-performance` | measuring, query plans, hot paths, weak-network pages, scaling limits | |
| 14 | `nobatyar-devops` | Dockerfile, compose, Caddy, env, backups, launch checklist | |
| 15 | `nobatyar-docs` | Blueprint, README, DEPLOY.md, `.env.example` upkeep | |

### Boundaries (to avoid overlap)

- **Architecture vs backend.** Architecture decides *whether* and *where* (options, approval). Backend covers *how to write it* in the existing conventions.
- **AI agents vs prompt engineering.** Agents cover tools, confirmations and the gateway. Prompts cover the text given to the model and how it is evaluated.
- **Frontend vs UI/UX.** Frontend covers code and wiring in `public/`. UI/UX covers layout, tokens, copy, states and accessibility decisions.
- **Security vs code review.** Code review runs the general order and points to the security checklist for sensitive changes.
- **Testing** owns test patterns. Other skills only state *what* must be tested.
- **Database vs performance.** Database covers schema and migrations. Performance covers measurement and query-plan work.
- **DevOps vs docs.** DevOps owns the deployment behaviour. Docs owns keeping DEPLOY.md and the Blueprint in sync.

## Invoking a skill manually

Type a slash command with the skill name in Claude Code, optionally followed by arguments:

```
/nobatyar-backend add an endpoint to list a customer's past bookings
/nobatyar-security review the OTP changes
/nobatyar-docs update the Blueprint after the Zarinpal sandbox test
```

You can also ask in plain words ("use the nobatyar-testing skill to …"). Persian works too ("با اسکیل nobatyar-devops …").

## Automatic discovery and activation

- When a session starts in this project, Claude Code scans `.claude/skills/*/SKILL.md` and loads only each skill's
  **`name` and `description`** from the YAML frontmatter into context.
- When your request matches a description, Claude loads that skill's full `SKILL.md`. It then reads any linked
  `references/*.md` only when needed (progressive disclosure). Descriptions therefore say *what* the skill covers and *when* to use it,
  and include Persian trigger words (سند، تست، امنیت، کند …).
- Several skills can be active in one task. For example, a new endpoint may use backend, testing and docs.
- Skills are loaded from the project's `.claude/skills/` folder. **Open Claude Code in the repository root** (`nobatyar-backend/`, the folder that contains this `.claude/`).
- Edits to a `SKILL.md` take effect in new sessions. Restart the session if a change doesn't seem to apply.

## Frontmatter format

```yaml
---
name: nobatyar-<area>        # lowercase letters, digits, hyphens; equals the folder name; ≤ 64 chars
description: <what + when>   # ≤ 1024 chars; drives automatic activation
argument-hint: "[…]"         # optional; shown when invoking with /
---
```

## Maintenance

- Keep facts in step with the code. When the stack, a command or a gate changes, update `CLAUDE.md` first, then the affected skill.
- Add a new skill only for a distinct area. Prefer extending an existing skill to creating an overlapping one.
- Never put secrets, keys, real phone numbers or server addresses in skills.
