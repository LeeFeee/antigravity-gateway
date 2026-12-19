# （本地构建网络受限，不声明 syntax frontend，使用 Docker 内置 frontend）
# Antigravity Gateway 2.3.0 + 本地增强（账号开关 / 自动更新守护）。
# /app/base = 官方 main + 已应用补丁 + 本地运行时模块覆盖层；
# 后续更新由 supervisor 下载新版并重放同一补丁集（patches/ 配方）。
FROM node:24-alpine

WORKDIR /build
COPY package.json package-lock.json ./
# --ignore-scripts：跳过 postinstall 环境自检（该检查运行时会自动做）
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY antigravity-gateway.js ./
COPY src/ ./src/
COPY native/ ./native/
COPY scripts/ ./scripts/
COPY integrations/ ./integrations/
COPY skills/ ./skills/

RUN mkdir -p /app/base /app/local-src /app/patches \
  && cp -a /build/. /app/base/ \
  && rm -rf /app/base/Dockerfile /app/base/docker-compose.yml

COPY supervisor.js /app/supervisor.js
COPY src/patch-engine.js src/update-service.js src/model-store.js src/dashboard-models.js src/dashboard-models.html src/call-log-store.js src/dashboard-logs.js src/dashboard-logs.html src/account-importer.js src/dashboard-account-import-ui.js /app/local-src/
COPY patches/ /app/patches/

# 基础版本注入覆盖层并应用补丁（与更新期完全同一引擎与配方）。
# 仓库源码已应用全部补丁：此处预期 0 applied / 10 already-applied；
# 仅当出现 anchor-missing/anchor-ambiguous/file-missing 等真实失配时才失败。
RUN cp /app/local-src/* /app/base/src/ \
  && node -e "const {applyPatches}=require('/app/base/src/patch-engine');const r=applyPatches('/app/base','/app/patches');const blocked=r.skipped.filter(s=>!String(s.reason).startsWith('already-applied'));if(blocked.length){console.error('补丁未命中：',JSON.stringify(blocked));process.exit(1)}console.log('补丁状态：applied=['+r.applied.map(a=>a.recipe).join(', ')+'] already-applied=['+r.skipped.filter(s=>String(s.reason).startsWith('already-applied')).map(s=>s.recipe).join(', ')+']')"

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    AGY_BASE_DIR=/app/base \
    AGY_LOCAL_SRC=/app/local-src \
    AGY_PATCH_DIR=/app/patches \
    ANTIGRAVITY_GATEWAY_HOST=0.0.0.0 \
    ANTIGRAVITY_GATEWAY_PORT=9897 \
    ANTIGRAVITY_GATEWAY_CONFIG_DIR=/data

# 原生传输二进制是 .gz 包，运行时 resolveNativeBinary 会解压
RUN chmod +x /app/base/scripts/*.js && mkdir -p /data

WORKDIR /app/base
EXPOSE 9897 51121
CMD ["node", "/app/supervisor.js"]
