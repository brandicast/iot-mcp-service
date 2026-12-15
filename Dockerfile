# =============================================================================
# Stage 1: Build TypeScript ESM & Copy Static Web Dashboard Assets
# =============================================================================
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund --maxsockets=1 --fetch-retries=5 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=20000

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY web ./web
COPY build-version.json* ./

ARG BUILD_FREEZE=1
ARG BUILD_SEQ=
ARG BUILD_VERSION=

RUN BUILD_FREEZE="$BUILD_FREEZE" BUILD_SEQ="$BUILD_SEQ" BUILD_VERSION="$BUILD_VERSION" npm run build \
  && npm prune --omit=dev \
  && npm cache clean --force

# =============================================================================
# Stage 2: Minimal Alpine Runtime (< 200 MB target, 60-120 MB RAM)
# =============================================================================
FROM node:24-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN mkdir -p /app/data /app/logs && chown -R node:node /app/data /app/logs

USER node

EXPOSE 3010 9613

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HTTP_PORT || 3010) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
