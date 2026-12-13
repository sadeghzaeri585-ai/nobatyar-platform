# Nobatyar API: no npm dependencies, so the image is just Node plus the source.
# Docker Hub is often unreachable from Iranian servers: set a registry mirror in the Docker daemon (DEPLOY.md),
# or set NODE_IMAGE in .env to the same image on a mirror you have checked works.
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/nobatyar.db \
    BACKUP_DIR=/data/backups

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public

# Database and backups live on a volume owned by the unprivileged node user.
RUN mkdir -p /data/backups && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

# node directly (not npm) so SIGTERM from `docker stop` reaches the server and it shuts down cleanly.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
