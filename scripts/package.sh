#!/usr/bin/env bash
# 统一打包脚本：在 release/ 下生成全平台产物
# 使用：VERSION=0.2.0 TAG=v0.2.0 bash scripts/package.sh
# 可选环境变量：SKIP_WINDOWS=1 SKIP_NFPM=1 SKIP_SOURCE=1
set -euo pipefail

VERSION="${VERSION:?需要 VERSION（不带 v）}"
TAG="${TAG:-v$VERSION}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
OUT="$ROOT/release"
STAGE="/tmp/nexus-package-stage"
rm -rf "$OUT" "$STAGE"
mkdir -p "$OUT" "$STAGE"

echo "==> 构建产物 v$VERSION"
npm run build >/dev/null

# ---------- 1. 源码+构建产物发行包（沿用既有命名） ----------
if [ "${SKIP_SOURCE:-0}" != "1" ]; then
  echo "==> 源码发行包"
  S="$STAGE/nexuscontrol-${TAG}"
  mkdir -p "$S"
  cp -r dist scripts src docs "$S/"
  cp package.json package-lock.json README.md LICENSE Dockerfile docker-compose.yml compose.infra.yml deploy.sh .env.example .dockerignore "$S/"
  cp -r .github "$S/"
  mkdir -p "$S/packaging" && cp -r packaging/bin packaging/nexuscontrol.service packaging/nexus.env "$S/packaging/" 2>/dev/null || true
  rm -rf "$S/docs/screenshots"
  (cd "$STAGE" && tar -czf "$OUT/nexuscontrol-${TAG}.tar.gz" "nexuscontrol-${TAG}")
  (cd "$OUT" && sha256sum "nexuscontrol-${TAG}.tar.gz" > "nexuscontrol-${TAG}.tar.gz.sha256")
fi

# ---------- 2. 生产依赖（Linux 预构建包共用） ----------
echo "==> 安装生产依赖"
PROD="$STAGE/prod"
mkdir -p "$PROD"
cp package.json package-lock.json "$PROD/"
(cd "$PROD" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1 || npm ci --omit=dev --no-audit --no-fund >/dev/null)
# better-sqlite3 / @node-rs/argon2 需要原生二进制，若 ignore-scripts 导致缺失则回退完整安装
if [ ! -d "$PROD/node_modules/better-sqlite3/build" ] && [ ! -d "$PROD/node_modules/better-sqlite3/prebuilds" ]; then
  (cd "$PROD" && npm rebuild better-sqlite3 @node-rs/argon2 >/dev/null 2>&1 || true)
fi

# ---------- 3. Linux 预构建 tar.gz（含 node_modules，开箱即用） ----------
echo "==> Linux 预构建包"
L="$STAGE/nexuscontrol-${TAG}-linux-amd64"
mkdir -p "$L/bin"
cp -r dist "$L/dist"
cp -r "$PROD/node_modules" "$L/node_modules"
cp package.json package-lock.json README.md LICENSE "$L/"
cat > "$L/bin/nexuscontrol" <<'WRAP'
#!/bin/sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$DIR/dist/server/main.js" "$@"
WRAP
chmod +x "$L/bin/nexuscontrol"
cp bin/nexuscontrol.mjs "$L/bin/nexuscontrol.mjs"
cat > "$L/install-service.sh" <<'SVC'
#!/bin/sh
# 在 Linux 上把当前目录注册为 systemd 服务（需 root）
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
[ "$(id -u)" = "0" ] || { echo "请使用 sudo 运行"; exit 1; }
id -u nexuscontrol >/dev/null 2>&1 || useradd --system --home-dir /var/lib/nexuscontrol --shell /usr/sbin/nologin nexuscontrol || true
mkdir -p /var/lib/nexuscontrol /etc/nexuscontrol
chown -R nexuscontrol:nexuscontrol /var/lib/nexuscontrol
[ -f /etc/nexuscontrol/nexus.env ] || cat > /etc/nexuscontrol/nexus.env <<'ENV'
NEXUS_BIND=0.0.0.0
NEXUS_PORT=8080
NEXUS_DATA_DIR=/var/lib/nexuscontrol
NEXUS_ADMIN_PASSWORD=
NEXUS_TUNNEL_AUTOSTART=0
ENV
chmod 0640 /etc/nexuscontrol/nexus.env
cat > /lib/systemd/system/nexuscontrol.service <<UNIT
[Unit]
Description=NexusControl 自托管 Agent 控制台
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=nexuscontrol
Group=nexuscontrol
WorkingDirectory=/var/lib/nexuscontrol
EnvironmentFile=/etc/nexuscontrol/nexus.env
ExecStart=$DIR/bin/nexuscontrol
Restart=on-failure
RestartSec=3
MemoryMax=256M
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload || true
echo "已安装服务。请编辑 /etc/nexuscontrol/nexus.env 设置 NEXUS_ADMIN_PASSWORD 后执行：systemctl enable --now nexuscontrol"
SVC
chmod +x "$L/install-service.sh"
(cd "$STAGE" && tar -czf "$OUT/nexuscontrol-${TAG}-linux-amd64.tar.gz" "nexuscontrol-${TAG}-linux-amd64")

# ---------- 4. deb / rpm（nfpm） ----------
if [ "${SKIP_NFPM:-0}" != "1" ]; then
  NFPN_BIN="${NFPM_BIN:-$(command -v nfpm || true)}"
  if [ -z "$NFPN_BIN" ]; then
    echo "==> 下载 nfpm"
    NV="2.39.0"
    curl -fsSL "https://github.com/goreleaser/nfpm/releases/download/v${NV}/nfpm_${NV}_Linux_x86_64.tar.gz" | tar -xz -C "$STAGE" nfpm
    NFPN_BIN="$STAGE/nfpm"
  fi
  echo "==> 生成 deb / rpm"
  RL="$STAGE/release-linux"
  mkdir -p "$RL"
  cp -r dist "$RL/dist"
  cp -r "$PROD/node_modules" "$RL/node_modules"
  cp package.json "$RL/"
  cp -r bin "$RL/bin"
  NR="$STAGE/nfpm-root"
  mkdir -p "$NR"
  ln -s "$RL" "$NR/release-linux"
  ln -s "$ROOT/packaging" "$NR/packaging"
  ln -s "$ROOT/LICENSE" "$NR/LICENSE"
  ln -s "$ROOT/docs" "$NR/docs"
  (cd "$NR" && VERSION="$VERSION" "$NFPN_BIN" package --config packaging/nfpm.yaml --target "$OUT/nexuscontrol_${VERSION}_amd64.deb")
  (cd "$NR" && VERSION="$VERSION" "$NFPN_BIN" package --config packaging/nfpm.yaml --target "$OUT/nexuscontrol-${VERSION}-1.x86_64.rpm")
fi

# ---------- 5. macOS 通用包（需本机 Node.js 22，首次运行自动装依赖） ----------
echo "==> macOS 包"
M="$STAGE/nexuscontrol-${TAG}-macos"
mkdir -p "$M/bin"
cp -r dist "$M/dist"
cp package.json package-lock.json README.md LICENSE "$M/"
cp bin/nexuscontrol.mjs "$M/bin/nexuscontrol.mjs"
cat > "$M/bin/nexuscontrol" <<'MACWRAP'
#!/bin/sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
if [ ! -d "$DIR/node_modules/better-sqlite3" ]; then
  echo "[NexusControl] 首次运行：安装生产依赖（需要 Node.js >= 22 与 npm）..."
  (cd "$DIR" && npm ci --omit=dev --no-audit --no-fund) || { echo "依赖安装失败：请先安装 Node.js >= 22（brew install node）"; exit 1; }
fi
exec node "$DIR/dist/server/main.js" "$@"
MACWRAP
chmod +x "$M/bin/nexuscontrol"
cat > "$M/INSTALL.txt" <<'TXT'
NexusControl macOS 使用说明
1. 需要 Node.js >= 22（brew install node 或 https://nodejs.org）
2. 解压后进入本目录，首次运行会自动安装生产依赖：
   ./bin/nexuscontrol --tunnel
   首次启动请设置 NEXUS_ADMIN_PASSWORD='你的强密码'（至少 10 位，含字母数字）
3. 可选：复制 packaging/macos/com.nexuscontrol.web.plist 到 ~/Library/LaunchAgents/ 并修改路径/密码后 launchctl load
TXT
cp packaging/macos/com.nexuscontrol.web.plist "$M/"
(cd "$STAGE" && tar -czf "$OUT/nexuscontrol-${TAG}-macos-universal.tar.gz" "nexuscontrol-${TAG}-macos")

# ---------- 6. Windows 便携包 + NSIS 安装包 ----------
if [ "${SKIP_WINDOWS:-0}" != "1" ]; then
  echo "==> Windows 便携包"
  W="$STAGE/nexuscontrol-${TAG}-windows-x64"
  mkdir -p "$W/dist" "$W/node"
  cp -r dist/* "$W/dist/"
  cp package.json package-lock.json "$W/"
  cp packaging/windows/nexuscontrol.cmd "$W/nexuscontrol.cmd"
  cp packaging/windows/icon.ico "$W/icon.ico"
  NODE_SHAS="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt)"
  NODE_FILE="$(printf '%s\n' "$NODE_SHAS" | grep -E 'win-x64\.zip$' | head -1 | awk '{print $2}')"
  [ -n "$NODE_FILE" ] || { echo "无法确定 Windows Node.js 版本"; exit 1; }
  curl -fsSL -o "$STAGE/node-win.zip" "https://nodejs.org/dist/latest-v22.x/${NODE_FILE}"
  unzip -q "$STAGE/node-win.zip" -d "$STAGE/node-extract"
  cp -r "$STAGE/node-extract"/node-*-win-x64/* "$W/node/"
  cat > "$W/README-WINDOWS.txt" <<'TXT'
NexusControl Windows 便携包
1. 首次运行需设置管理员主密码（至少 10 位，含字母数字）：
   setx NEXUS_ADMIN_PASSWORD "YourStrongPass2027"
2. 双击 nexuscontrol.cmd（或在终端运行）
   首次运行会自动用内置 Node.js 安装生产依赖（需要联网）
3. 浏览器访问 http://localhost:8080；默认绑定 0.0.0.0 并开启 cloudflared 免登录隧道
   （需要放行 Windows 防火墙 8080 端口）
4. 也支持 npm 安装：npm install -g nexuscontrol
TXT
  (cd "$STAGE" && zip -qr "$OUT/nexuscontrol-${TAG}-windows-x64.zip" "nexuscontrol-${TAG}-windows-x64")

  if command -v makensis >/dev/null 2>&1; then
    echo "==> 生成 Windows 安装程序（NSIS）"
    NS="$STAGE/nsis"
    mkdir -p "$NS/windows-bundle"
    cp -r "$W"/* "$NS/windows-bundle/"
    cp packaging/windows/installer.nsi "$NS/installer.nsi"
    (cd "$NS" && makensis -V2 -DVERSION="$VERSION" installer.nsi >/dev/null)
    mv "$NS/nexuscontrol-${VERSION}-windows-x64-setup.exe" "$OUT/nexuscontrol-${TAG}-windows-x64-setup.exe"
  else
    echo "提示：未安装 makensis，跳过 NSIS 安装程序（CI 会安装 nsis 生成）"
  fi
fi

# ---------- 7. 鸿蒙工程源码包 ----------
echo "==> 鸿蒙工程源码包"
(cd "$ROOT/platforms" && zip -qr "$OUT/nexuscontrol-${TAG}-harmony-source.zip" harmony)

# ---------- 8. 校验和 ----------
echo "==> 生成校验和"
(cd "$OUT" && rm -f checksums.txt && sha256sum * | grep -v ' checksums.txt$' > checksums.txt || true)
echo "==> 完成，产物如下："
ls -lh "$OUT"
