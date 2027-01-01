#!/usr/bin/env bash
# NexusControl 部署入口：up / down / logs / status / backup / restore / help
set -euo pipefail
cd "$(dirname "$0")"

COMPOSE="${COMPOSE_CMD:-docker compose}"
ENV_FILE=".env"

usage() {
  cat <<'USAGE'
用法: ./deploy.sh <命令>

命令:
  up        构建并启动服务（首次会自动从 .env.example 生成 .env）
  down      停止并移除容器（保留数据卷目录）
  logs      跟踪查看日志
  status    查看容器状态与健康检查
  backup    触发一次 SQLite 一致性快照备份（VACUUM INTO）到 ./data/backups
  restore   从 ./data/backups/<file> 恢复（需在容器停止后执行，需重新输入主密码校验）
  help      显示本帮助

环境变量（写入 .env）:
  NEXUS_PORT=8080
  NEXUS_BIND=127.0.0.1          # 改为 0.0.0.0 对外暴露时必须同时设置 NEXUS_ADMIN_PASSWORD
  NEXUS_ADMIN_PASSWORD=          # 仅用于非交互初始化；留空则首次访问走设置向导
  NEXUS_TRANSLATE_BACKEND=       # LibreTranslate 兼容后端地址
  NEXUS_TRUST_PROXY=0            # 反代层数（信任 X-Forwarded-For 的跳数）
USAGE
}

read_env() {
  # 读取 .env 中的键值（不执行文件内容）
  local key="$1"
  [ -f "$ENV_FILE" ] || { echo ""; return; }
  local line
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  echo "${line#*=}"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || { echo "错误: 未找到 docker，请先安装 Docker Engine。" >&2; exit 1; }
  docker info >/dev/null 2>&1 || { echo "错误: Docker 守护进程未运行，请先启动 Docker。" >&2; exit 1; }
}

cmd_up() {
  require_docker
  if [ ! -f "$ENV_FILE" ]; then
    cp .env.example .env
    echo "[deploy] 已从 .env.example 生成 .env，请按需修改后重新执行 ./deploy.sh up"
    exit 0
  fi
  local bind pw port
  bind="$(read_env NEXUS_BIND)"; bind="${bind:-127.0.0.1}"
  pw="$(read_env NEXUS_ADMIN_PASSWORD)"; pw="${pw:-}"
  port="$(read_env NEXUS_PORT)"; port="${port:-8080}"
  if [ "$bind" != "127.0.0.1" ] && [ "$bind" != "localhost" ] && [ -z "$pw" ]; then
    echo "错误: NEXUS_BIND=$bind 将服务暴露到非本机地址，但 NEXUS_ADMIN_PASSWORD 为空。" >&2
    echo "请在 .env 设置 NEXUS_ADMIN_PASSWORD（至少 10 位且含字母与数字），或改回 NEXUS_BIND=127.0.0.1。" >&2
    exit 1
  fi
  mkdir -p data/sqlite data/backups data/uploads
  # 容器内以非 root 用户（uid 10001）运行，需要把宿主机数据目录属主交给它
  chown -R 10001:10001 data/sqlite data/backups data/uploads 2>/dev/null || echo "[deploy] 警告: 无法调整数据目录属主（非 root），请手动执行 chown -R 10001:10001 data/"
  $COMPOSE up -d --build
  echo "[deploy] 等待健康检查…"
  for i in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1; then
      echo "[deploy] 已启动: http://localhost:${port}"
      if [ -z "$pw" ]; then
        echo "[deploy] 未设置 NEXUS_ADMIN_PASSWORD：首次访问将进入设置向导（无默认凭据）。"
      else
        echo "[deploy] 已使用 NEXUS_ADMIN_PASSWORD 完成非交互初始化（初始化密码仅首次生效）。"
      fi
      return 0
    fi
    sleep 1
  done
  echo "错误: 健康检查超时，请执行 ./deploy.sh logs 查看日志。" >&2
  exit 1
}

cmd_down() { require_docker; $COMPOSE down; }
cmd_logs() { require_docker; $COMPOSE logs -f --tail=200; }
cmd_status() { require_docker; $COMPOSE ps; }
cmd_backup() {
  require_docker
  $COMPOSE exec -T nexus node -e "
    const D = require('better-sqlite3');
    const path = require('path');
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join('/data/backups', 'manual-' + ts + '.db');
    const db = new D('/data/nexus.db');
    db.prepare('VACUUM INTO ?').run(out);
    const check = new D(out, { readonly: true });
    console.log('[backup] 已生成', out, 'integrity_check =', check.pragma('integrity_check', { simple: true }));
    check.close(); db.close();
  "
}
cmd_restore() {
  require_docker
  local file="${1:-}"
  [ -n "$file" ] || { echo "用法: ./deploy.sh restore <备份文件名>" >&2; exit 1; }
  [ -f "data/backups/$file" ] || { echo "错误: 找不到 data/backups/$file" >&2; exit 1; }
  echo "警告: 离线恢复将直接替换 ./data/sqlite/nexus.db，仅在控制台无法启动时使用。" >&2
  echo "常规场景请使用控制台「设置与安全 → 备份与恢复」：会先校验主密码与 integrity_check，失败自动回滚。" >&2
  read -r -p "确认继续离线恢复？(yes/no): " ans
  [ "$ans" = "yes" ] || { echo "已取消"; exit 1; }
  $COMPOSE stop nexus >/dev/null
  cp "data/sqlite/nexus.db" "data/backups/pre-restore-$(date +%s).db" 2>/dev/null || true
  rm -f data/sqlite/nexus.db-wal data/sqlite/nexus.db-shm
  cp "data/backups/$file" "data/sqlite/nexus.db"
  $COMPOSE start nexus >/dev/null
  echo "[deploy] 离线恢复完成，已保存恢复前快照到 data/backups/pre-restore-*.db；请用该备份的主密码登录校验。"
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  up) cmd_up ;;
  down) cmd_down ;;
  logs) cmd_logs ;;
  status) cmd_status ;;
  backup) cmd_backup ;;
  restore) cmd_restore "$@" ;;
  help|-h|--help) usage ;;
  *) echo "未知命令: $cmd" >&2; usage; exit 1 ;;
esac
