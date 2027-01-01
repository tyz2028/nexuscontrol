#!/bin/sh
set -e
if ! id -u nexuscontrol >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/nexuscontrol --shell /usr/sbin/nologin nexuscontrol >/dev/null 2>&1 || true
fi
mkdir -p /var/lib/nexuscontrol
chown -R nexuscontrol:nexuscontrol /var/lib/nexuscontrol
chmod 0640 /etc/nexuscontrol/nexus.env 2>/dev/null || true
chown root:nexuscontrol /etc/nexuscontrol/nexus.env 2>/dev/null || true
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
if ! grep -Eq '^NEXUS_ADMIN_PASSWORD=.+' /etc/nexuscontrol/nexus.env 2>/dev/null; then
  echo ""
  echo "================================================================"
  echo " NexusControl 已安装。首次启动前请执行："
  echo "   sudo nano /etc/nexuscontrol/nexus.env   # 设置 NEXUS_ADMIN_PASSWORD"
  echo "   sudo systemctl enable --now nexuscontrol"
  echo " 然后浏览器访问 http://<服务器IP>:8080"
  echo "================================================================"
  echo ""
fi
