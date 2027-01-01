#!/usr/bin/env bash
# 部署 NexusControl Edge 到 Cloudflare Workers + D1
# 需要环境变量：CLOUDFLARE_API_TOKEN（Workers Scripts:Edit + D1:Edit）、CLOUDFLARE_ACCOUNT_ID
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "缺少 CLOUDFLARE_API_TOKEN 或 CLOUDFLARE_ACCOUNT_ID。请在 GitHub 仓库 Settings → Secrets and variables → Actions 中添加后，到 Actions → Deploy Cloudflare Workers 手动运行。" >&2
  exit 1
fi

WRANGLER="npx --yes wrangler@3.114.17"
echo "[edge] 查询或创建 D1 数据库 nexuscontrol-edge-db ..."
$WRANGLER d1 create nexuscontrol-edge-db >/tmp/nexus-d1-create.log 2>&1 || true

# 解析 database_id（兼容不同 wrangler 版本的输出格式）
DB_ID=$($WRANGLER d1 list --json 2>/dev/null | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try { const arr=JSON.parse(s); const f=arr.find(x=>x.name==="nexuscontrol-edge-db"); if(f) process.stdout.write(String(f.uuid||f.database_id||"")); } catch {}
});')

if [ -z "$DB_ID" ]; then
  DB_ID=$(grep -Eo 'database_id\s*=\s*"[^"]+"' /tmp/nexus-d1-create.log | head -n1 | sed -E 's/.*"([^"]+)"/\1/' || true)
fi

if [ -z "$DB_ID" ]; then
  echo "未能解析 D1 database_id，请手动执行 wrangler d1 create nexuscontrol-edge-db 并填入 wrangler.toml" >&2
  exit 1
fi

echo "[edge] 使用 D1 database_id=$DB_ID"
sed -i.bak -E "s/^database_id = \".*\"/database_id = \"$DB_ID\"/" wrangler.toml
rm -f wrangler.toml.bak

echo "[edge] 执行远程 D1 迁移 ..."
$WRANGLER d1 migrations apply nexuscontrol-edge-db --remote --yes

echo "[edge] 部署 Worker ..."
$WRANGLER deploy --config wrangler.toml

if [ -n "${NEXUS_MASTER_KEY:-}" ]; then
  echo "[edge] 写入 NEXUS_MASTER_KEY secret ..."
  printf '%s' "$NEXUS_MASTER_KEY" | $WRANGLER secret put NEXUS_MASTER_KEY
fi
echo "[edge] 部署完成！"
