# ---- Stage 1: builder（安装全部依赖并编译 TypeScript） ----
FROM node:22-bookworm-slim AS builder
WORKDIR /app

# 先复制依赖清单，利用构建缓存
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# ---- Stage 2: runtime（仅拷贝产物与生产依赖） ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    NEXUS_PORT=8080 \
    NEXUS_DATA_DIR=/data \
    NEXUS_BIND=0.0.0.0

RUN groupadd --system --gid 10001 nexus \
    && useradd --system --uid 10001 --gid nexus --home-dir /app --shell /usr/sbin/nologin nexus \
    && mkdir -p /data && chown -R nexus:nexus /data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist
USER nexus

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.NEXUS_PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server/main.js", "server", "--foreground"]
