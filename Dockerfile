# ==============================================================================
# Iceberg Probe — Multi-Stage Production Dockerfile (Web SPA + SQLite API Stack)
# Pinned to Node.js 22 LTS (>=22.13.0 <23.0.0) for unflagged built-in node:sqlite
# ==============================================================================

FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/agent-core/package.json ./packages/agent-core/package.json
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json
COPY app/package.json ./app/package.json

RUN npm ci

COPY packages/agent-core ./packages/agent-core
COPY server ./server
COPY web ./web

RUN npm run build:server && npm run build:web

# ==============================================================================
# Runtime Stage — Least-privilege non-root container, zero devDependencies
# ==============================================================================
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/agent-core/package.json ./packages/agent-core/package.json
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json
COPY app/package.json ./app/package.json

RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=builder /app/packages/agent-core/dist ./packages/agent-core/dist
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist
COPY web/server.mjs ./web/server.mjs
COPY deploy ./deploy

RUN mkdir -p /data && chown -R node:node /data /app

USER node
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '4173') + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "deploy/start-stack.mjs"]
