# 部署说明（阶段 12 / 4）

## 1. 快速部署（Docker Compose）

```bash
cp .env.example .env
# 编辑 .env：至少确认 NEXUS_PORT、NEXUS_BIND、NEXUS_ADMIN_PASSWORD
./deploy.sh up
curl -s http://127.0.0.1:8080/healthz
```

- 根入口 `docker-compose.yml` 通过 `include: [compose.infra.yml]` 拆分应用栈与基础设施栈（`monitoring` profile 的 Beszel Agent 默认不启动：`docker compose --profile monitoring up -d`）。
- 多阶段构建：`builder` 安装全部依赖并 `tsc` 编译 + 拷贝静态资源；`runtime` 使用 `node:22-bookworm-slim`，仅生产依赖 + `dist/`，以 uid 10001 非 root 运行。
- 数据卷：`./data/sqlite` → `/data`（SQLite 库）、`./data/backups` → `/data/backups`、`./data/uploads` → `/data/uploads`（外观上传）。`deploy.sh up` 会先创建目录并 `chown -R 10001:10001`。
- 资源限制：控制台 `mem_limit: 256m`；监控 Agent `mem_limit: 64m`。
- 健康检查：`/healthz`（容器 HEALTHCHECK 应用内 GET，`deploy.sh` 轮询 30 次）。

### 绑定与初始化的约束（v0.3.0 起）

v0.3 起默认 `NEXUS_BIND=0.0.0.0`、`NEXUS_DEFAULT_CREDENTIALS=1`（默认凭据引导开启）。

| 场景 | 行为 |
| --- | --- |
| 默认启动（无环境变量，`bind=0.0.0.0`） | 自动以 `root` / `123456` 初始化（数据库标记 `default_credentials=1`），允许对外监听并打印安全提示，登录后顶部横幅提醒改密 |
| 登录后修改密码（或 `NEXUS_ADMIN_PASSWORD` 初始化） | 数据库标记清为 `0`，重启不会重置密码，启动时不再打印默认密码提示 |
| `NEXUS_DEFAULT_CREDENTIALS=0` + `bind=0.0.0.0` + 无 `NEXUS_ADMIN_PASSWORD` | **拒绝启动**（`main.ts` 退出码 1），要求显式配置强密码或改回回环绑定 |
| `NEXUS_DEFAULT_CREDENTIALS=0` + `bind=127.0.0.1` + 无密码 | 允许启动，首次访问进入设置向导（设置强密码并展示恢复密钥） |
| 任意绑定 + `NEXUS_ADMIN_PASSWORD` 非空（未初始化时） | 首次启动非交互初始化（默认用户名取 `NEXUS_ADMIN_USER` 或 `root`），跳过向导 |
| 容器内运行（`NEXUS_CONTAINER=1`） | 容器内监听 `0.0.0.0`（否则端口映射无法访问），对宿主机的暴露范围由 compose `ports` 的绑定地址决定 |

`NEXUS_ADMIN_PASSWORD` 只影响首次初始化；后续改密请在控制台「设置与安全」中操作（触发全量 re-key），并删除 `.env` 中的初始化密码。

### GHCR 镜像直接拉取与客户端连接

```bash
docker pull ghcr.io/tyz2028/nexuscontrol:latest
docker run -d --name nexuscontrol -p 8080:8080 -v nexus-data:/data ghcr.io/tyz2028/nexuscontrol:latest
# 默认 http://服务器IP:8080 账号 root 密码 123456（建议加 -e NEXUS_ADMIN_PASSWORD='强密码' 或在登录后立即改密）

# 在其他机器上用轻客户端接入（本地 127.0.0.1:8081，只代理不建本地业务库）
nexuscontrol client --server http://服务器IP:8080
```

`NEXUS_ADMIN_PASSWORD` 只影响首次初始化；后续改密请在控制台「设置与安全」中操作（触发全量 re-key），并删除 `.env` 中的初始化密码。

## 2. TLS 终止位置与反向代理信任边界

推荐拓扑：

```
浏览器/终端 ──HTTPS──> Cloudflare / nginx / Caddy（TLS 终止） ──HTTP(内网)──> NexusControl 127.0.0.1:8080
```

- **TLS 在反代/CF 终止**，控制台本身不做证书管理；反代到控制台只走回环或内网。
- 控制台默认 `NEXUS_TRUST_PROXY=0`：**不信任** `X-Forwarded-For`，客户端 IP 取 TCP 对端地址。
- 若在反代后部署，设 `NEXUS_TRUST_PROXY=<代理层数>`（如 CF Tunnel + nginx 两层则设 2）。此时限流与审计按 `X-Forwarded-For` 倒数第 N 跳取值，**不要**在没有反代的情况下设置该值，否则来源可被伪造。
- 生产环境（`NODE_ENV=production`）会话 Cookie 自动加 `Secure`，因此必须经 HTTPS 访问；纯 HTTP 仅限本机开发。
- 反代需保留 `X-Request-Id`（若上游未带由控制台生成）、`Host` 头，并把 SSE 路径 `/api/events` 设为不缓冲（`proxy_buffering off` / `X-Accel-Buffering: no`，服务端已加该响应头）。

## 3. 三种启动方式

**A. Docker Compose（推荐）**：见上。

**B. systemd（裸机/虚拟机）**

```ini
# /etc/systemd/system/nexuscontrol.service
[Unit]
Description=NexusControl
After=network.target

[Service]
Type=simple
User=nexus
WorkingDirectory=/opt/nexuscontrol
Environment=NODE_ENV=production NEXUS_PORT=8080 NEXUS_BIND=127.0.0.1 NEXUS_DATA_DIR=/var/lib/nexuscontrol
ExecStart=/usr/bin/node /opt/nexuscontrol/dist/server/main.js
Restart=on-failure
RestartSec=3
# 内存上限约 256MiB（RSS 崩溃后自动拉起）
MemoryMax=256M
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/nexuscontrol

[Install]
WantedBy=multi-user.target
```

```bash
sudo -u nexus npm ci && sudo -u nexus npm run build
sudo systemctl daemon-reload && sudo systemctl enable --now nexuscontrol
journalctl -u nexuscontrol -f
```

**C. 单二进制/单进程（开发或最小部署）**

```bash
npm ci && npm run build
NEXUS_DATA_DIR=./data NEXUS_PORT=8080 NEXUS_BIND=127.0.0.1 node dist/server/main.js
```

进程崩溃后重启即可：状态机在启动时按 `recover_policy` 自动恢复（见 `docs/architecture.md`）。需要守护请用 systemd 或容器重启策略，**不要**用无保护的 `nohup`。

## 4. 健康检查与观测

- `GET /healthz`：`{"status":"ok","service":"nexuscontrol","version":"0.1.0",...}`
- `GET /api/system/metrics`（需登录）：RSS/堆/CPU/内存/磁盘/任务/通知计数；界面「监控与定时」每 5s 刷新。
- 日志：stdout 结构化 JSON（每请求一行，含 `requestId`、耗时、状态）；慢请求（>1s）单独 `warn`；异常带 `stack`。

## 5. 备份与恢复

- 界面/接口：`POST /api/backups` → 生成 `data/backups/nexus-<UTC>-v<schema>.db`（`VACUUM INTO` + `integrity_check` + sha256 + schema 版本），同时写 `backup_records`。
- 恢复：`POST /api/backups/restore`（界面会要求输入该备份的主密码）。**主密码不匹配 → 409 `PASSWORD_MISMATCH` + 恢复指引，现有数据不变**；恢复前自动生成 `pre-restore` 快照，恢复失败自动回滚。
- 命令行离线恢复（仅控制台无法启动时）：`./deploy.sh restore <文件名>`（会先确认，并保存恢复前快照）。

## 6. 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 启动即退出，提示端口被占用 | `NEXUS_PORT` 被占用 | 换端口或停止占用进程；`EADDRINUSE` 映射为 `PORT_IN_USE` |
| 容器内 `unable to open database file` | 宿主目录属主不是 10001 | `chown -R 10001:10001 data/` 后重试 |
| 非回环绑定被拒绝启动 | `NEXUS_BIND=0.0.0.0` 且未设 `NEXUS_ADMIN_PASSWORD` | 设置密码或改回 `127.0.0.1` |
| 登录总是 401 | 忘记主密码 / Cookie 被 Secure 限制 | 用恢复密钥重置；生产必须 HTTPS |
| 翻译始终显示原文 | 未配置 `NEXUS_TRANSLATE_BACKEND` 或后端不可达 | 配置 LibreTranslate 兼容地址；查看提示中的原因 |
| 模型调用 403 | 权限矩阵未授权该 Agent/思考深度 | 在「模型与协议 → 权限矩阵」添加规则（默认拒绝） |
| 模型调用 504/502 | 上游超时/不可达/返回错误 | 检查 `base_url`、Key、网络；504 为超时（20s） |
| 公网 webhook 被 403 | 签名或时间戳不合法 | 用 `X-Nexus-Timestamp` + `HMAC-SHA256(ts + '.' + body)`，`X-Nexus-Signature: sha256=<hex>`，时间窗 ±5 分钟 |
| 匿名接口 429 | 超过 60 req/min/IP | 等待窗口重置；反代场景检查 `NEXUS_TRUST_PROXY` |
| 服务重启后任务停在 RUNNING | 未走崩溃恢复或被策略阻塞 | 重启会按 `recover_policy` 处理；查看任务 Step 的 `error` 字段 |
| Windows/容器内存超限 | 并发过高 | 查 `/api/system/metrics` 的 `rssBytes`；压测基线见 `docs/loadtest-report.md` |

## 7. 内网穿透（cloudflared 免登录隧道）

不想配置公网 IP、域名与证书时，可直接用内置的 cloudflared Quick Tunnel 获得临时 https 地址：

```bash
NEXUS_ADMIN_PASSWORD='你的强密码123' nexuscontrol --tunnel
# 或在 .env / systemd 环境中设置 NEXUS_TUNNEL_AUTOSTART=1，并在控制台「基础设施 → 隧道」查看 URL / 启动 / 停止
```

- `--tunnel` 同时把绑定地址设为 `0.0.0.0`（进程内强制，便于本机与局域网访问）并自动开启隧道；未设置强 `NEXUS_ADMIN_PASSWORD` 时仍会拒绝启动。
- 首次启动会从 GitHub Releases 下载对应平台的 `cloudflared` 二进制到数据目录（校验来源为官方 release），下载失败会保留原因并提示手动放置路径 `NEXUS_CLOUDFLARED_PATH`。
- 隧道进程以 `--no-autoupdate --protocol http2` 启动，URL 形如 `https://xxx.trycloudflare.com`，由进程 stderr 解析并实时推给前端；进程退出/异常状态在「隧道」卡片与 `GET /api/tunnel/status` 可见。
- Quick Tunnel 是临时随机域名，重启后变化；需要固定域名请使用 Cloudflare 命名隧道或自建反代 + TLS。
- 共享出口 IP 可能被 Cloudflare 临时限流（`429 quick tunnel provisioning failed`），等待后重试即可。
- 暴露前建议先跑 `nexuscontrol doctor`，确认「公网暴露保护」「绑定地址」项符合预期。

## 8. 诊断

```bash
nexuscontrol doctor
```

检查项：Node.js 版本（>=22）、数据目录可写、SQLite `integrity_check` / WAL / schema 版本、磁盘剩余、内存 RSS、监听绑定与公网暴露保护、cloudflared 是否可用、通知死信。界面「运维 → 诊断」调用同一套诊断接口（`GET /api/diagnostics`）。反馈问题时请附上该输出。

## 9. 升级

- 升级前先做一次备份（`POST /api/backups` 或 `./deploy.sh backup`）。
- 迁移脚本可重复执行（`schema_migrations` 表去重，`CREATE TABLE IF NOT EXISTS`）；禁止降级到旧版本（旧版本不会识别新 schema，需用升级前备份恢复）。
- 拉取新镜像后 `./deploy.sh up` 会重建容器并保留 `./data`。

---

## v0.4.0 补充：默认后台守护与云托管入口

- npm 安装后直接在终端执行 `nexuscontrol` 或 `nexuscontrol server` 现在默认作为**后台守护进程**启动（父进程立即退出，日志写入 `<dataDir>/nexus-server.log`，PID 写入 `<dataDir>/nexus-server.pid`），使用 `nexuscontrol status`、`nexuscontrol logs -f` 和 `nexuscontrol stop` 管理。systemd、Docker、launchd 等托管场景会自动或应显式使用 `server --foreground`。
- 原生配置接管若需离线恢复，可执行 `nexuscontrol restore-providers`（无需服务在线或解锁密钥库）。
- 部署到 Vercel、Cloudflare Workers（D1 边缘版）或 Cloudflare Containers（完整镜像）的完整步骤与限制说明见 [cloudflare-and-vercel.md](cloudflare-and-vercel.md)。
