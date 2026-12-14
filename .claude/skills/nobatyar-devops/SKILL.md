---
name: nobatyar-devops
description: DevOps and deployment for Nobatyar — Dockerfile (node:22-alpine, non-root, /data volume), docker-compose with Caddy auto-HTTPS, TRUST_PROXY, env configuration, health checks, graceful shutdown, SQLite backups/restore, Docker Hub mirrors for Iranian servers, Let's Encrypt/DNS, and the local dev servers (.claude/launch.json). Use when preparing or troubleshooting a deployment, editing deployment files, writing ops docs, or checking launch readiness. Never deploys or changes production without explicit approval.
argument-hint: "[task or symptom]"
---

# DevOps & deployment — Nobatyar

The source of truth for the procedure is `DEPLOY.md` (Persian). Keep it in sync with any change here.

## Topology

```
Internet ─https→ caddy (80/443, auto cert LE→ZeroSSL, HSTS, zstd/gzip) ─→ app:3000 (not published) ─→ /data/nobatyar.db
```

- **`Dockerfile`:**
  - Base image from `ARG NODE_IMAGE` (default `node:22-alpine`).
  - Copies only `package.json`, `src`, `public`.
  - Env: `NODE_ENV=production PORT=3000 DB_PATH=/data/nobatyar.db BACKUP_DIR=/data/backups`.
  - Runs as `USER node`. Healthcheck: `wget /api/health`.
  - `CMD node src/server.js` (not npm, so SIGTERM reaches Node).
- **`docker-compose.yml`:**
  - `app` gets `env_file: .env`, `TRUST_PROXY=1`, `BASE_URL=https://${DOMAIN}`, and the `app_data` volume, with `stop_grace_period: 15s`.
  - `caddy` gets the `Caddyfile` and the `caddy_data`/`caddy_config` volumes.
- **`.dockerignore`** keeps `.env`, `*.db`, tests, `.bat` and docx out of the image.
- **App behaviour:**
  - SIGTERM/SIGINT drain requests, close the DB, and force-exit after 10 s.
  - Backup at start and then daily (`VACUUM INTO`, keep `BACKUP_KEEP`=14).
  - A warning if `BASE_URL` is not https in production.

## Local development

- `.claude/launch.json` defines `nobatyar` (`npm start`, port 3000) and `nobatyar-demo` (port 3001).
- `npm run demo` is a seeded in-memory demo with OTP on. SMS stays dry-run unless `SMS_LIVE=1` and `SMS_ALLOWLIST` are both set.
- Env comes from `.env` through `--env-file-if-exists`. Document every new variable in `.env.example`, with an empty value.

## Rules

- **Do not deploy, SSH to servers, push images, or edit a server's `.env` unless the user explicitly asks in this session.**
- **Changing deployment behaviour needs approval.** That covers ports, TLS/HSTS, volumes, the user, the healthcheck, the proxy trust, the backup policy, and image sources.
- **`TRUST_PROXY=1` is safe only while the app port stays unpublished.** Never add `ports:` to `app`.
- **Secrets:** use `.env` on the server only. Never bake them into the image, compose file, Caddyfile or docs. Generate `REPORT_SALT` and `OTP_PEPPER` with `openssl rand -hex 32`.
- **Iranian servers:**
  - Docker Hub is often unreachable. Configure `registry-mirrors` in `/etc/docker/daemon.json` with a mirror the user confirms works, or set `NODE_IMAGE`/`CADDY_IMAGE`.
  - Don't hard-code a mirror you haven't verified.
- **DNS and TLS:** the A record must point to the server and ports 80 and 443 must be open. Read failures with `docker compose logs caddy`.
- **Destructive operations** (`docker compose down -v`, volume deletion, DB restore over live data) need explicit confirmation of what will be lost. Take a backup first.

## Launch-readiness checklist (phase-1 gate)

- [ ] https works and http redirects. `/api/health` returns `{"ok":true}`.
- [ ] Startup log shows `Proxy : … TRUST_PROXY=1`, `Backup : daily …`, the SMS mode and the payments mode.
- [ ] OTP arrives on a real phone. WebOTP autofill works on Android Chrome over https.
- [ ] The Zarinpal **sandbox** payment round-trip works with an https callback.
- [ ] An off-server backup copy exists and a restore was rehearsed.
- [ ] `SMS_ALLOWLIST` is emptied only once the DB has no sample numbers.
- [ ] The Kavenegar key is restricted to the server IP. The Neshan key allows the production domain.

## Not built yet (Blueprint)

- CI pipeline.
- Uptime and error monitoring.
- Log shipping.
- Off-site backup automation.
- PostgreSQL/Redis services.

Propose them with options and get approval before adding them.

Docker is not installed on the development PC, so the image has not been built there. Say so when relevant instead of claiming that a container was tested.
