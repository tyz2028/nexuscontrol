#!/bin/sh
# NexusControl 一键安装脚本（Linux / macOS / 通用 Unix）
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.sh | sh
#   sh install.sh --version v0.2.0 --method npm|deb|rpm|tar --tunnel --no-service
set -eu

REPO="tyz2028/nexuscontrol"
VERSION="latest"
METHOD="auto"
TUNNEL=0
NO_SERVICE=0
INSTALL_DIR=""
PORT="${NEXUS_PORT:-8080}"

log() { printf '[NexusControl 安装] %s\n' "$*"; }
err() { printf '[NexusControl 安装] 错误：%s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 ;;
    --method) METHOD="${2:-}"; shift 2 ;;
    --dir) INSTALL_DIR="${2:-}"; shift 2 ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --tunnel) TUNNEL=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    -h|--help)
      cat <<'USAGE'
NexusControl 安装脚本
  --version <vX.Y.Z|latest>   指定版本（默认最新）
  --method <auto|npm|deb|rpm|tar>  安装方式（默认自动选择）
  --tunnel                    启用 cloudflared 免登录隧道（绑定 0.0.0.0）
  --dir <路径>                自定义安装目录（tar 方式）
  --no-service                不创建系统服务
  --port <端口>               默认 8080
USAGE
      exit 0 ;;
    *) err "未知参数 $1（使用 --help 查看用法）" ;;
  esac
done

OS="$(uname -s)"
case "$OS" in
  Linux) OS_NAME="linux" ;;
  Darwin) OS_NAME="macos" ;;
  *) err "当前系统 $OS 暂不支持自动安装，请使用 npm install -g nexuscontrol 或 Docker" ;;
esac

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) ARCH="$RAW_ARCH" ;;
esac

if [ "$VERSION" = "latest" ]; then
  TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" | sed 's#.*/tag/##')" || err "无法获取最新版本，请用 --version 指定版本"
  [ -n "$TAG" ] || err "无法获取最新版本，请用 --version 指定版本"
else
  case "$VERSION" in v*) TAG="$VERSION" ;; *) TAG="v$VERSION" ;; esac
fi
VER="${TAG#v}"
BASE="https://github.com/${REPO}/releases/download/${TAG}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

download() {
  url="$1"; out="$2"
  log "下载 $url"
  curl -fL --retry 3 --connect-timeout 15 -o "$out" "$url" || err "下载失败：$url"
}

node_ok() {
  have node || return 1
  v="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$v" -ge 22 ]
}

is_root() { [ "$(id -u)" = "0" ]; }
HAS_SYSTEMD=0
if [ "$OS_NAME" = "linux" ] && [ -d /run/systemd/system ] && have systemctl; then HAS_SYSTEMD=1; fi

install_systemd() {
  exec_path="$1"
  user_mode="${2:-0}"
  if [ "$user_mode" = "1" ]; then
    unit_dir="$HOME/.config/systemd/user"
    mkdir -p "$unit_dir"
    cat > "$unit_dir/nexuscontrol.service" <<EOF
[Unit]
Description=NexusControl 自托管 Agent 控制台
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/nexuscontrol/nexus.env
ExecStart=$exec_path server --foreground
Restart=on-failure
RestartSec=3
MemoryMax=256M

[Install]
WantedBy=default.target
EOF
    env_dir="$HOME/.config/nexuscontrol"
    env_file="$env_dir/nexus.env"
    log "已写入用户级 systemd 服务：$unit_dir/nexuscontrol.service"
    return
  fi
  if ! id -u nexuscontrol >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/nexuscontrol --shell /usr/sbin/nologin nexuscontrol >/dev/null 2>&1 || true
  fi
  mkdir -p /var/lib/nexuscontrol /etc/nexuscontrol /lib/systemd/system
  chown -R nexuscontrol:nexuscontrol /var/lib/nexuscontrol
  env_file="/etc/nexuscontrol/nexus.env"
  if [ ! -f "$env_file" ]; then
    cat > "$env_file" <<EOF
NEXUS_BIND=${BIND_ADDR:-0.0.0.0}
NEXUS_PORT=$PORT
NEXUS_DATA_DIR=/var/lib/nexuscontrol
# 首次启动必须设置主密码（至少 10 位，同时包含字母与数字）
NEXUS_ADMIN_PASSWORD=
NEXUS_TUNNEL_AUTOSTART=$([ "$TUNNEL" = "1" ] && echo 1 || echo 0)
NEXUS_TRUST_PROXY=0
EOF
    chmod 0640 "$env_file"
    chown root:nexuscontrol "$env_file" 2>/dev/null || true
  fi
  cat > /lib/systemd/system/nexuscontrol.service <<EOF
[Unit]
Description=NexusControl 自托管 Agent 控制台
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nexuscontrol
Group=nexuscontrol
WorkingDirectory=/var/lib/nexuscontrol
EnvironmentFile=$env_file
ExecStart=$exec_path server --foreground
Restart=on-failure
RestartSec=3
MemoryMax=256M
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  log "已写入 systemd 服务：/lib/systemd/system/nexuscontrol.service"
}

print_finish() {
  cat <<EOF

============================================================
NexusControl ${TAG} 安装完成

启动方式：
EOF
  if [ "$OS_NAME" = "linux" ] && [ "$NO_SERVICE" = "0" ] && [ "$HAS_SYSTEMD" = "1" ] && is_root; then
    cat <<EOF
  1) 编辑 /etc/nexuscontrol/nexus.env 设置 NEXUS_ADMIN_PASSWORD（必须）
  2) sudo systemctl enable --now nexuscontrol
  3) 浏览器访问 http://<服务器IP>:${PORT}
EOF
  else
    TUNNEL_FLAG=""
    [ "$TUNNEL" = "1" ] && TUNNEL_FLAG=" --tunnel"
    cat <<EOF
  NEXUS_BIND=0.0.0.0 NEXUS_ADMIN_PASSWORD='你的强密码' nexuscontrol${TUNNEL_FLAG}
  浏览器访问 http://<服务器IP>:${PORT}
EOF
  fi
  cat <<EOF
启用云端免登录隧道（可选）：nexuscontrol --tunnel
诊断命令：nexuscontrol doctor
文档：https://github.com/${REPO}#readme
============================================================
EOF
}

# ---------------- 选择安装方式 ----------------
if [ "$METHOD" = "auto" ]; then
  if [ "$OS_NAME" = "linux" ] && [ "$ARCH" = "amd64" ] && is_root && have dpkg; then
    METHOD="deb"
  elif [ "$OS_NAME" = "linux" ] && [ "$ARCH" = "amd64" ] && is_root && have rpm; then
    METHOD="rpm"
  elif node_ok && have npm; then
    METHOD="npm"
  elif [ "$OS_NAME" = "linux" ] && [ "$ARCH" = "amd64" ]; then
    METHOD="tar"
  else
    err "未找到 Node.js >= 22 与 npm。请先安装 Node.js 22+（https://nodejs.org）后重试，或使用 Docker。"
  fi
fi

BIND_ADDR="0.0.0.0"
[ "$TUNNEL" = "1" ] && BIND_ADDR="0.0.0.0"

case "$METHOD" in
  npm)
    node_ok || err "npm 方式需要 Node.js >= 22"
    have npm || err "未找到 npm"
    log "使用 npm 全局安装 nexuscontrol@${VER}"
    NPM_ALLOW=""
    if npm --version 2>/dev/null | awk -F. '{exit !($1>=12)}'; then
      NPM_ALLOW="--allow-scripts=better-sqlite3,ssh2,cpu-features"
    fi
    if ! npm install -g "nexuscontrol@${VER}" --no-audit --no-fund $NPM_ALLOW; then
      err "npm 全局安装失败（可能无权限）。可改用：sudo npm install -g nexuscontrol@${VER} --allow-scripts=better-sqlite3,ssh2,cpu-features 或 --method tar"
    fi
    BIN_PATH="$(command -v nexuscontrol || true)"
    [ -n "$BIN_PATH" ] || BIN_PATH="$(npm config get prefix 2>/dev/null)/bin/nexuscontrol"
    if [ "$OS_NAME" = "linux" ] && [ "$NO_SERVICE" = "0" ] && [ "$HAS_SYSTEMD" = "1" ] && is_root; then
      install_systemd "$BIN_PATH" 0
    fi
    print_finish
    ;;
  deb)
    [ "$ARCH" = "amd64" ] || err "deb 目前仅提供 amd64，请改用 --method npm 或 --method tar"
    have dpkg || err "未找到 dpkg"
    is_root || err "deb 安装需要 root 权限（sudo）"
    DEB="$TMP/nexuscontrol_${VER}_amd64.deb"
    download "${BASE}/nexuscontrol_${VER}_amd64.deb" "$DEB"
    dpkg -i "$DEB" || { log "dpkg 安装缺少依赖，尝试 apt-get -f install"; apt-get update -y >/dev/null 2>&1 || true; apt-get install -f -y || err "依赖安装失败（需要 Node.js >= 22，可从 https://nodejs.org 安装后重试）"; }
    if [ "$PORT" != "8080" ]; then sed -i "s/^NEXUS_PORT=.*/NEXUS_PORT=${PORT}/" /etc/nexuscontrol/nexus.env 2>/dev/null || true; fi
    if [ "$TUNNEL" = "1" ]; then sed -i "s/^NEXUS_TUNNEL_AUTOSTART=.*/NEXUS_TUNNEL_AUTOSTART=1/" /etc/nexuscontrol/nexus.env 2>/dev/null || true; fi
    print_finish
    ;;
  rpm)
    [ "$ARCH" = "amd64" ] || err "rpm 目前仅提供 x86_64，请改用 --method npm 或 --method tar"
    have rpm || err "未找到 rpm"
    is_root || err "rpm 安装需要 root 权限（sudo）"
    RPM="$TMP/nexuscontrol-${VER}-1.x86_64.rpm"
    download "${BASE}/nexuscontrol-${VER}-1.x86_64.rpm" "$RPM"
    if have dnf; then dnf install -y "$RPM" || err "dnf 安装失败（需要 Node.js >= 22，可从 https://nodejs.org 安装后重试）";
    else rpm -Uvh "$RPM" || err "rpm 安装失败（需要已安装 Node.js >= 22）"; fi
    if [ "$PORT" != "8080" ]; then sed -i "s/^NEXUS_PORT=.*/NEXUS_PORT=${PORT}/" /etc/nexuscontrol/nexus.env 2>/dev/null || true; fi
    if [ "$TUNNEL" = "1" ]; then sed -i "s/^NEXUS_TUNNEL_AUTOSTART=.*/NEXUS_TUNNEL_AUTOSTART=1/" /etc/nexuscontrol/nexus.env 2>/dev/null || true; fi
    print_finish
    ;;
  tar)
    node_ok || err "压缩包方式需要 Node.js >= 22，请先安装 Node.js 22+（https://nodejs.org）"
    if [ "$OS_NAME" = "linux" ]; then
      [ "$ARCH" = "amd64" ] || err "tar 预构建包目前仅提供 amd64，其他架构请使用 npm install -g nexuscontrol"
      ASSET="nexuscontrol-${TAG}-linux-amd64.tar.gz"
      DEFAULT_DIR="/opt/nexuscontrol"
      BIN_LINK="/usr/local/bin/nexuscontrol"
    else
      ASSET="nexuscontrol-${TAG}-macos-universal.tar.gz"
      DEFAULT_DIR="/usr/local/lib/nexuscontrol"
      BIN_LINK="/usr/local/bin/nexuscontrol"
    fi
    TARGET_DIR="${INSTALL_DIR:-$DEFAULT_DIR}"
    if [ -z "$INSTALL_DIR" ] && ! is_root; then
      TARGET_DIR="$HOME/.local/share/nexuscontrol"
      BIN_LINK="$HOME/.local/bin/nexuscontrol"
      mkdir -p "$HOME/.local/bin"
    else
      [ -z "$INSTALL_DIR" ] && is_root || true
    fi
    download "${BASE}/${ASSET}" "$TMP/pkg.tar.gz"
    rm -rf "$TARGET_DIR"
    mkdir -p "$TARGET_DIR"
    tar -xzf "$TMP/pkg.tar.gz" -C "$TARGET_DIR" --strip-components=1
    if [ -w "$(dirname "$BIN_LINK")" ] || is_root; then
      mkdir -p "$(dirname "$BIN_LINK")"
      ln -sf "$TARGET_DIR/bin/nexuscontrol" "$BIN_LINK" 2>/dev/null || true
    fi
    if [ "$OS_NAME" = "linux" ] && [ "$NO_SERVICE" = "0" ] && [ "$HAS_SYSTEMD" = "1" ] && is_root; then
      install_systemd "$TARGET_DIR/bin/nexuscontrol" 0
    fi
    [ -w "$BIN_LINK" ] || log "提示：请将 $(dirname "$BIN_LINK") 加入 PATH"
    print_finish
    ;;
  *)
    err "不支持的安装方式：$METHOD" ;;
esac
