# NexusControl

<p align="center"><img src="docs/assets/cover.png" alt="NexusControl 封面" width="100%" /></p>

[![CI & Release](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml/badge.svg)](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml)
[![Latest Release](https://img.shields.io/github/v/release/tyz2028/nexuscontrol?display_name=tag)](https://github.com/tyz2028/nexuscontrol/releases/latest)
[![npm](https://img.shields.io/npm/v/nexuscontrol)](https://www.npmjs.com/package/nexuscontrol)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)

自托管 Agent 控制台——**控制层，不是渲染层**。把 Agent 基础设施（模型路由、多 Agent 编排、权限矩阵、凭证与密钥、通知、监控、定时任务、插件运行时、内网穿透、远程节点、Web 终端、外观与吉祥物）搬进一个可自托管的 Web 控制台，终端 Agent 保持原生能力。

> 状态：v0.4.0。单元/集成测试 100 项、Playwright E2E 20 项全绿；支持 npm（服务端 / 轻客户端）/ GHCR Docker 镜像一键拉取 / deb / rpm / Linux 预构建包 / Windows 安装器与便携包 / macOS / Android 内置运行时 APK / iOS / 鸿蒙（ArkTS 源码）/ PWA。产品介绍页已部署到 GitHub Pages：<https://tyz2028.github.io/nexuscontrol/>。

---

## 快速开始

### 1. 服务端一体化部署（推荐：GHCR 内置镜像直接拉取，零配置）

```bash
# 直接拉取内置镜像并运行（镜像已包含全部依赖，无需编译、无需装 Node）
docker pull ghcr.io/tyz2028/nexuscontrol:latest
docker run -d --name nexuscontrol -p 8080:8080 -v nexus-data:/data ghcr.io/tyz2028/nexuscontrol:latest
# 浏览器打开 http://服务器IP:8080 ，用户名 root 密码 123456 登录，登录后请立即改密
```

也可以用 npm 一键安装并启动一体化服务端（包含全部功能，默认绑定 `0.0.0.0:8080`）：

```bash
npm install -g nexuscontrol
nexuscontrol                 # 默认后台守护启动（不再前台刷屏），0.0.0.0:8080
nexuscontrol status          # 查看后台进程与运行状态
nexuscontrol logs -n 100     # 查看最近 100 行日志（加 -f 持续跟踪）
nexuscontrol stop            # 停止后台服务
```

- **v0.4.0 起默认后台运行**：CLI 直接执行 `nexuscontrol` / `nexuscontrol server` 会作为脱离终端的守护进程在后台启动，父进程立即返回，PID 与日志保存在数据目录（默认 `~/.nexuscontrol/nexus-server.pid` 和 `nexus-server.log`）。需要在前台运行调试时加 `--foreground`（Docker / systemd / 安卓本地运行时均已默认带 `--foreground`）。完整命令表见下文「后台守护命令」。`npm start` 与 Docker 默认保持前台运行以便容器编排托管。

- **默认账号**：用户名 `root`，密码 `123456`（首次启动自动初始化）。登录后顶部有黄色安全横幅提醒改密，可在「设置与安全」同时修改用户名与强密码（不少于 10 位，含字母和数字）。也可在 `docker run` 时加 `-e NEXUS_ADMIN_PASSWORD='你的强密码123'` 预置强密码跳过默认凭据。
- **默认凭据开关**：如需恢复「无默认凭据、首次访问强制设密码」向导，设置环境变量 `NEXUS_DEFAULT_CREDENTIALS=0`。此模式下非回环绑定必须配 `NEXUS_ADMIN_PASSWORD` 强密码，否则拒绝启动。
- **npm 12 兼容零报错**：npm 12+ 默认拦截依赖安装脚本。即使不加 `--allow-scripts`，首次运行时也会自动补装 better-sqlite3 预编译二进制；若仍无法获取原生模块，会自动回退到 Node 内置 `node:sqlite` 与 `scrypt`，保证正常启动不报错。

### 2. 轻客户端（只装壳，连接任意服务端，也可本地运行）

```bash
# 轻客户端默认监听本机 127.0.0.1:8081，不在本机建业务数据库
nexuscontrol client --server http://192.168.1.10:8080
# 打开 http://127.0.0.1:8081 ，登录页输入「服务器地址 + 用户名 + 密码」即可连接远端；
# 不填 --server 时也可在登录页手动填写，或填本机内置运行时地址 http://127.0.0.1:8080。
```

### 3. 公网隧道与一键脚本

```bash
# 公网免登录隧道：绑定 0.0.0.0 并自动拉起 cloudflared，建议设置 NEXUS_ADMIN_PASSWORD 强密码
NEXUS_ADMIN_PASSWORD='你的强密码123' nexuscontrol --tunnel

# Linux / macOS 一键脚本
curl -fsSL https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.sh | sh

# Windows PowerShell
irm https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.ps1 | iex
```

### 全平台安装包

每次发布都会在 [Releases](https://github.com/tyz2028/nexuscontrol/releases/latest) 附上全平台产物与 `checksums.txt`：

| 平台 | 产物 | 安装方式 |
| --- | --- | --- |
| 全平台（Node 22+） | npm 包 `nexuscontrol@X.Y.Z` | `npm install -g nexuscontrol@X.Y.Z` |
| Debian / Ubuntu | `nexuscontrol_X.Y.Z_amd64.deb` | `sudo dpkg -i` 后 `sudo systemctl enable --now nexuscontrol`，配置在 `/etc/nexuscontrol/nexus.env` |
| RHEL / Fedora / openSUSE | `nexuscontrol-X.Y.Z-1.x86_64.rpm` | `sudo rpm -Uvh` 后同样由 systemd 托管 |
| Linux x64 通用 | `nexuscontrol-vX.Y.Z-linux-amd64.tar.gz` | 内含生产依赖，解压即用，附 `install-service.sh` |
| Windows x64 | `nexuscontrol-vX.Y.Z-windows-x64-setup.exe` | NSIS 安装器，内置 Node 运行时、开始菜单/桌面快捷方式 |
| Windows x64 便携 | `nexuscontrol-vX.Y.Z-windows-x64.zip` | 双击 `nexuscontrol.cmd`，首次运行自动装依赖 |
| macOS | `nexuscontrol-vX.Y.Z-macos-universal.tar.gz` | 需本机 Node 22+，附 LaunchAgent 模板 |
| Android 7.0+ | `nexuscontrol-vX.Y.Z-android.apk`（约 64MB） | 内置 Node.js 运行时与完整服务端，手机可直接「本地运行」当服务器，也可切换「连接远端」填地址登录 |
| iOS 16+ | `nexuscontrol-vX.Y.Z-ios-unsigned.ipa` | 未签名包需自签；更简单的做法是 Safari 打开控制台「添加到主屏幕」走 PWA |
| HarmonyOS | `nexuscontrol-vX.Y.Z-harmony-source.zip` | ArkTS 工程源码，DevEco Studio 打开签名构建 HAP |
| 浏览器 / 桌面 | PWA | 控制台自带 manifest + Service Worker，可离线打开壳并安装为应用 |
| Docker | `ghcr.io/tyz2028/nexuscontrol:X.Y.Z` | 见上方 `docker run` |

各平台详细步骤、签名说明与自行打包方式见 [`docs/platforms.md`](docs/platforms.md)。

---

## 功能总览

| 模块 | 入口 | 说明 |
| --- | --- | --- |
| **v0.4.0 后台守护启动** | CLI / 任意终端 | 默认后台脱离终端运行、日志写文件不刷屏，配套 `status` / `logs [-f]` / `stop` / `restart`；Docker、systemd、安卓与 `npm start` 使用 `--foreground` 正确托管 |
| **v0.4.0 智能体接管中心** | 智能体接管 | 19 个编码 Agent 目录扫描；覆盖 Codex、Claude Code、ZCode、CodeBuddy、DeepSeek Harness、OpenCode 等；支持会话隔离接管（不碰原配置）、原生配置写入（字节快照备份 + 一键恢复 + `nexuscontrol restore-providers` 离线恢复）、CLI/ACP 后台拉起、一键安装 CLI；工具级模型网关保留 tool_calls / tool_use / Responses function_call |
| **v0.4.0 常驻 BOT 协作** | BOT 协作 | BOT 是接管其他编码智能体的常驻智能体：独立 `SOUL.md`/`MEMORY.md`、目录白名单 realpath 防越权、挂载技能正文注入、CLI/ACP/内置网关三种后端；`/handoff` 自主接力默认需 Grant 授权并记审计（用户显式 `/handoff` 可直接执行）、多 BOT 群组四模式、跨机 HTTP 委派、定时计划、Webhook 与 Telegram 渠道 |
| **v0.4.0 插件双市场** | 插件市场 | 12 款零权限原生工具离线一键安装即调；Octopus 官方在线市场（`octoterm.si` 36+ 插件/主题）中文简介/分类/搜索/一键安装，SHA-256 强校验 + 防 Zip Slip，官方 ESM 插件在 `vm.SourceTextModule` 沙箱桥内运行 MCP 工具，主题包一键写入外观中心并全局应用 |
| **v0.4.0 工作技能库** | 工作技能 | 对齐 Octopus `SKILL.md` 规范，12 个内置技能一键安装，支持新建编辑、URL/GitHub 目录/zip/tar.gz 导入（可选 SHA-256 与私有仓库 Token），原子同步到 Claude Code、Codex、CodeBuddy、ZCode、Cursor、Gemini、Copilot、Agents 等 8 个技能目录 |
| **v0.4.0 GitHub 与 Git 工作台** | GitHub | PAT 加密连接（DEK 加密存凭证表，不落明文）与 OAuth 设备码登录；仓库/Issues/PR/Actions/Releases 全流程操作；本地 `git clone`（Token 经 extraheader 环境变量注入，绝不写入 `.git/config` 或 argv）、分支/提交/Worktree/文件编辑；GitHub Webhook HMAC 验签自动触发指定 BOT |
| **v0.4.0 Vercel 与 Cloudflare** | 云部署适配 | 根目录 `vercel.json` + `api/index.ts` Serverless 流式反向代理（一键导入按钮 + `NEXUS_SERVER_URL` 指引）；`deploy/cloudflare/` Workers + D1 + Web Crypto 边缘版（PBKDF2 登录、AES-GCM Key 加密、OpenAI/Anthropic 模型网关与 SSE、Octopus 代理、内置网页控制台、Actions 一键部署工作流）；支持 Cloudflare Containers 跑完整镜像 |
| 服务端 / 轻客户端分离 | CLI 子命令 `server` / `client` | 服务端一体化部署默认绑定 0.0.0.0、root/123456 引导登录后可改；轻客户端只跑静态壳与反向代理，地址+用户名+密码登录任意机器 |
| Octopus 原生登录与云主机 | 云主机 | P-256 ECDSA 设备签名原生登录章鱼终端（设备码 / 邮箱验证码 / OAuth / Token 导入），云主机列表、开关机、创建、预览链接、接入 Octopus AI 网关 |
| 额度池 | 额度池 | 聚合 Octopus 钱包积分与本地各模型供应商用量/配额，支持手动维护总额度与单位 |
| 多服务商预设与外部统一网关 | 模型与协议 | 16+ 服务商预设一键添加、一键拉取模型列表；生成网关密钥后 `/v1/chat/completions`（OpenAI 兼容）与 `/v1/messages`（Anthropic 兼容）可在任意机器、任意工具调用 |
| 自定义吉祥物与亮白 UI | 外观中心 / 全局 | 上传自定义图片作吉祥物（魔数与大小校验），左侧导航可收起/展开，默认清亮白主题 |
| 密钥管理 | 设置与安全 | Argon2id(64MiB,t=3,p=4) → KEK → 包裹随机 DEK；改密全量重加密；恢复密钥重置 |
| 状态机 | 任务与 Agent | Task / Run / Step 三层枚举，幂等键，崩溃恢复策略 rerun/skip/fail |
| 通知 | 设置与安全 | at-least-once、退避 1m/5m/30m、超 3 次死信、可重投；渠道含站内、Webhook、Telegram、飞书 |
| 模型与协议 | 模型与协议 | 供应商绑定（AES-256-GCM）、OpenAI / Anthropic / Ollama 协议网关、路由表、三层提示词、权限矩阵 |
| 翻译 | 模型与协议 | LibreTranslate 兼容后端、回译校验、失败只显示原文 + 原因 |
| 多 Agent 编排 | 任务与 Agent | Boot 编排器拆解 规划→编码→审查、角色路由、五层人设、SSE 状态驱动吉祥物 |
| 福利聚合 | 福利聚合 | 官方 API → 浏览器接管 → 不支持三档降级，按时区日切，有效期分档 |
| 监控与定时 | 监控与定时 | RSS/CPU/内存/磁盘/任务/通知指标，五阶段定时任务（采集→分析→汇总→通知→归档） |
| 插件运行时与市场 | 插件 | 三档安全模式（strict/balanced/developer）、`--permission` 子进程 + `vm` 沙箱、能力权限审批、Ed25519 签名验签、内置插件市场（[tyz2028/nexus-plugins](https://github.com/tyz2028/nexus-plugins)） |
| 内网穿透 | 基础设施 | 一键下载 cloudflared 并启动免登录 Quick Tunnel，状态实时推送；`--tunnel` 同时绑定 `0.0.0.0` |
| SSH / 节点 / 连接器 | 基础设施 | 加密 SSH 凭证、端口转发、远程节点健康探测、GitHub/GitLab/HTTP/Webhook 连接器（SSRF 防护与同源校验） |
| 告警与预算 | 运维 | 多阈值用量预算（幂等触发）、告警分发到各通知渠道 |
| 保留策略与多目标备份 | 运维 | 审计/通知/日志/备份自动清理；备份同步到本地 / WebDAV / S3（SigV4） |
| Web 终端 | 运维 | 浏览器内 Shell，Cookie 会话 + 同源校验，日志留痕；无 PTY 环境自动降级为行模式 |
| 诊断 | 运维 | `nexuscontrol doctor` 与页面「诊断」：数据库完整性、WAL、磁盘、内存、绑定暴露面、隧道二进制、通知死信 |
| 外观与吉祥物 | 外观中心 | CSS 变量契约主题（切换不刷新）：深空黑 / 午夜紫 / 松林绿 / 晨雾白 + **Fluent 云母** / **Mochi 软糖**（灵感来自 [FluentPy](https://github.com/XDDXMT/FluentPy) 与 [mochi-compose](https://github.com/feice11/mochi-compose)）；背景图魔数校验、五态吉祥物、自定义包校验 |
| 移动端与 PWA | 全局 | 底部 Tab 导航、Android/iOS 原生壳、离线壳缓存、可安装到主屏幕 |

界面：默认清亮白主题（#F5F8FC + #2679D8），保留深空黑 / 午夜紫 / Fluent 云母 / Mochi 软糖等主题；桌面左侧导航可收起 + 右侧内容区，移动端（≤820px）底部 Tab；中/英文切换。

### 界面截图

| **智能体接管中心** | **插件双市场** |
| --- | --- |
| ![智能体接管](docs/screenshots/18-agents.png) | ![插件市场](docs/screenshots/19-market.png) |
| **BOT 常驻团队** | **工作技能库** |
| ![BOT 团队](docs/screenshots/20-bots.png) | ![工作技能](docs/screenshots/21-skills.png) |
| **GitHub 连接与 Git 工作台** | **移动端插件市场** |
| ![GitHub](docs/screenshots/22-github.png) | ![移动端市场](docs/screenshots/23-mobile-market.png) |

| 总览 | 插件运行时与市场 |
| --- | --- |
| ![总览](docs/screenshots/03-dashboard.png) | ![插件](docs/screenshots/11-plugins.png) |
| **基础设施（隧道 / SSH / 节点 / 连接器）** | **运维（预算 / 保留 / 备份 / 终端 / 诊断）** |
| ![基础设施](docs/screenshots/12-infra.png) | ![运维](docs/screenshots/13-ops.png) |
| **Octopus 云主机与原生登录** | **额度池** |
| ![云主机](docs/screenshots/16-cloud.png) | ![额度池](docs/screenshots/17-pool.png) |
| **移动端插件页** | **移动端运维页** |
| ![移动端插件](docs/screenshots/14-mobile-plugins.png) | ![移动端运维](docs/screenshots/15-mobile-ops.png) |

更多截图（首次向导、恢复密钥、模型、任务、监控、外观、设置、移动端总览）见 [`docs/screenshots`](docs/screenshots)。

> 产品介绍页：已部署至 GitHub Pages **<https://tyz2028.github.io/nexuscontrol/>**（源码 [`site/index.html`](site/index.html)，由 `.github/workflows/pages.yml` 自动发布）。风格参照 WorkBuddy 介绍页的分区叙事，并融合 FluentPy / mochi-compose 的 Fluent 云母与 Mochi 软糖视觉语言。

---

## 工作原理（简述）

```
浏览器 / 移动端 App / PWA
        │ HTTPS（Cloudflare Quick Tunnel 或自建反代）
        ▼
┌──────────────────────────── 单一 Node.js 进程 ────────────────────────────┐
│ ingress：限流 · Origin/CSRF · 会话 Cookie · 公开端点白名单 · SSE           │
│ app.ts：REST /api/*  +  /manifest.webmanifest · /sw.js · /icons/*         │
│                                                                            │
│  控制面：auth（Argon2id+DEK） state（Task/Run/Step） notifier（死信重投）   │
│          gateway（协议转换/路由） prompts  permissions  orchestrator        │
│          uiconfig（主题/吉祥物） scheduler（五阶段） checkins               │
│  新增：  plugins（验签/审批/子进程宿主） tunnel（cloudflared）              │
│          ssh  nodes  connectors  alerts/budget  retention  backup-targets  │
│          terminal（WebSocket） diagnostics                                 │
│                                                                            │
│  SQLite（WAL，busy_timeout=5000，单写者队列），备份用 VACUUM INTO           │
│  插件子进程：node --permission --allow-fs-read=<插件目录> plugin-host.mjs   │
└────────────────────────────────────────────────────────────────────────────┘
```

- **零构建前端**：`src/web/` 下原生 ES Module SPA，无打包器；Service Worker 缓存静态壳，API 与 SSE 永不缓存。
- **插件安全**：市场索引和每个插件包都用 Ed25519 签名，公钥内置于 `trusted-keys.ts` 并带有效期；安装时验签、校验 sha256、解包防穿越；调用插件走独立 Node 子进程，只开放读取自身目录，网络访问受 `allowedHosts` 白名单约束；`net:fetch` 等能力需在控制台人工审批。
- **内网穿透**：`--tunnel` 将监听地址设为 `0.0.0.0`，下载 GitHub 官方 cloudflared，以 `--protocol http2` 启动 Quick Tunnel，从 stderr 解析公网 URL 并通过 SSE 推给前端；失败时保留进程内原因并写入日志。
- **密钥链**：主密码 → Argon2id 派生 KEK → AES-256-GCM 包裹随机 DEK → 所有供应商 Key / SSH 凭证 / 节点令牌 / 备份目标密钥均由 DEK 加密；改密只重包 DEK 并重加密，恢复密钥可重置。

更完整的设计与决策见 [`docs/architecture.md`](docs/architecture.md)、[`docs/adr/`](docs/adr) 与 [`docs/plugins.md`](docs/plugins.md)。

---

## 常用命令

```bash
nexuscontrol                  # 启动（默认 127.0.0.1:8080，数据目录 ./data）
nexuscontrol --tunnel         # 绑定 0.0.0.0 并开启 cloudflared 免登录隧道
nexuscontrol doctor           # 环境诊断（Node 版本 / 数据目录 / 数据库 / 端口 / 暴露面）
nexuscontrol --version        # 版本号
nexuscontrol --help           # 全部参数与环境变量
```

主要环境变量：`NEXUS_PORT`、`NEXUS_BIND`、`NEXUS_DATA_DIR`、`NEXUS_ADMIN_PASSWORD`、`NEXUS_TUNNEL_AUTOSTART=1`、`NEXUS_PLUGIN_REGISTRY_URL`、`NEXUS_PLUGIN_SIGNATURE_MODE`（strict/balanced/developer）、`NEXUS_RATE_AUTH_PER_MIN`、`NEXUS_RATE_PUBLIC_PER_MIN`、`NEXUS_FAULT_INJECT`。完整清单见 `.env.example` 与 `nexuscontrol --help`。

---

## 开发与测试

```bash
npm install
npm run dev          # tsx watch
npm run build        # tsc + 复制静态资源与插件宿主
npm test             # vitest：80 项单测/集成（真实子进程崩溃恢复、插件验签/沙箱、SSH、WS 终端、SigV4…）
npm run test:e2e     # Playwright（使用系统 Chromium，可设 CHROMIUM_PATH）
npm run loadtest -- --base=http://127.0.0.1:8099 --sessions=10 --minutes=0.4
bash scripts/package.sh   # 本地产出全部平台安装包到 release/
```

### 插件开发

```bash
node scripts/plugin-keygen.mjs                 # 生成 Ed25519 密钥对
node scripts/plugin-sign.mjs plugins/my-plugin # 为插件目录生成 signature.json
node scripts/build-registry.mjs                # 打包 tgz、计算 sha256、签名 plugins.json
```

插件包结构、权限声明、市场索引格式与发布流程见 [`docs/plugins.md`](docs/plugins.md)。

---

## 自动发布

每次向 `main` 推送代码，GitHub Actions 自动完成：校验（类型检查 · 80 项单测 · 构建 · 启动冒烟 · npm 包内容检查）→ 计算并提交版本号 → 并行打包全平台产物与 Android/iOS/Docker → 发布 npm 包、创建 GitHub Release（附全部安装包、校验和与安装说明）。npm 发布令牌保存在仓库 Secret `NPM_TOKEN` 中，不随代码入库。流水线细节、产物与回滚见 [`docs/ci-cd.md`](docs/ci-cd.md)。

---

## 阶段完成度（如实记录）

| 阶段 | 状态 | 已交付 | 未交付 / 偏差 |
| --- | --- | --- | --- |
| 0 ADR | 已完成 | `docs/adr/001`–`010` 定稿 | — |
| 1a 骨架+模式+密码+WAL | 已完成 | 首次设密、本地/远程探测、端口冲突提示、WAL+busy_timeout=5000、单写者队列、响应式 UI、崩溃重启数据保留 | 「远程模式」是探测引导，不是跨实例反向代理 |
| 1b 状态机+Notifier+边界 | 已完成 | 三层状态机/幂等/崩溃恢复（含真实 SIGKILL 子进程）、Notifier 契约+死信+重投、SSE、审计 | — |
| 1.5 密钥管理 | 已完成 | Argon2id、全量重加密、恢复密钥、令牌撤销、备份密码不匹配显式拒绝 | — |
| 2 模型与协议层 | 部分完成 | 供应商绑定、凭证加密不回显、协议转换网关、路由表、三层提示词、翻译降级 | 未接 Claude Code / Codex 客户端壳；思考深度未按会话持久化 |
| 3 多 Agent 编排 | 部分完成 | Boot 编排器、角色路由、Task/Run/Step 复用、人设 CRUD/导出、SSE→吉祥物 | 浏览器 CDP 接管未实现；跨进程 Agent 进程未落地 |
| 4 基础设施管理 | 已完成 | SSH 凭证/执行/转发、节点探测、cloudflared 免登录隧道（绑定 0.0.0.0）、统一 ingress | 浏览器 CDP 远程接管仍缺；节点仅做健康探测，未做任务调度 |
| 5 可观测性与福利 | 已完成 | 用量聚合、福利三档降级、监控页、预算阈值告警（幂等）、告警多渠道分发 | 福利「浏览器接管领取」未接（依赖阶段 3 CDP） |
| 6 外部服务连接 | 已完成 | GitHub / GitLab / HTTP / Webhook 连接器，SSRF 防护、同源校验、读写 scope 与调用审计 | 邮箱 / MCP / Vercel 专用连接器未单独实现，可用通用 HTTP 连接器替代 |
| 7 扩展与插件 | 已完成 | 插件运行时（`--permission` + vm 沙箱）、三档安全模式、权限审批、Ed25519 验签、Skills 同步、插件市场（独立仓库） | 应用挂载（把插件作为独立页面挂进导航）未实现 |
| 8 权限/外观/粘性 | 已完成 | 三维权限矩阵、设备授权流、匿名白名单过滤、外观中心、Telegram/飞书通知真实发送 | 外部 IM 测试依赖真实凭据（单测用本地假服务） |
| 9 监控与定时任务 | 已完成 | 控制台指标、五阶段定时任务、断点续跑、通知集成、诊断页、压测报告 | Beszel/Netdata 仅部署模板 |
| 10 数据生命周期 | 已完成 | VACUUM INTO 快照、恢复前快照+回滚、保留策略定时清理、本地/WebDAV/S3 多目标分发 | 一键迁移、选择性恢复、pg_dump 未做 |
| 11 终端适配与安卓更新 | 部分完成 | Web 终端（WebSocket，Cookie+同源校验，日志留痕）、Android/iOS/鸿蒙原生壳与 PWA | 无 PTY 环境降级为行模式；iOS/鸿蒙成品包需自签（CI 产出未签名 IPA，鸿蒙给源码） |
| 12 Docker 一键部署 | 已完成 | 多阶段 Dockerfile、compose、deploy.sh、健康检查、绑定/密码强约束 | 沙箱内 `docker stats` 不可读，内存以 `/api/system/metrics` 与压测为准 |
| 13 外观与吉祥物 | 已完成 | 全套外观 API、背景魔数校验、主题 CSS 校验、五态吉祥物、自定义包校验 | 自定义吉祥物包仅支持 JSON |
| 14 插件标准仓库 | 已完成 | 包结构、生命周期、市场索引、Ed25519 验签、内置插件、独立市场仓库 `tyz2028/nexus-plugins` | 应用挂载未做 |
| 15 全平台发行 | 已完成 | npm、deb、rpm、Linux 预构建包、Windows 安装器/便携包、macOS、Android APK、iOS 未签名 IPA、鸿蒙源码、PWA | 本沙箱内 cloudflared Quick Tunnel 受出口 IP 限流（429）未能测通公网 URL，二进制下载、启动与错误呈现已验证；iOS 未签名包在 CI 由 macOS runner 构建 |

---

## 目录结构

```
bin/nexuscontrol.mjs        npm bin 入口
src/server/                 后端（TypeScript，ESM）
  app.ts                    路由/中间件/SSE/静态资源
  main.ts                   CLI（--tunnel / doctor / --version）
  db.ts                     SQLite 迁移、WAL、单写者写队列
  crypto.ts keys.ts auth.ts Argon2id、AES-256-GCM、re-key、恢复密钥、会话
  state.ts notifier.ts      状态机与崩溃恢复、通知退避/死信
  gateway.ts prompts.ts translate.ts permissions.ts orchestrator.ts
  uiconfig.ts checkins.ts scheduler.ts backup.ts ingress.ts probe.ts
  plugins.ts sign.ts trusted-keys.ts plugin-host.mjs   插件运行时/验签/宿主
  tunnel.ts ssh.ts nodes.ts connectors.ts             基础设施
  alerts.ts retention.ts backup-targets.ts            运维
  terminal.ts diagnostics.ts                          Web 终端与诊断
src/web/                    零构建 SPA（index.html + assets/ + icons/ + manifest + sw.js）
platforms/                  android / ios / harmony 原生壳工程
packaging/                  nfpm（deb/rpm）、NSIS、systemd、launchd、Windows 包装脚本
scripts/                    install.sh / install.ps1 / package.sh / 插件签名与市场构建 / 截图 / 压测
docs/                       adr、architecture、deployment、ci-cd、platforms、plugins、screenshots
tests/unit/                 vitest（80 项）
tests/e2e/                  Playwright（11 项）
```

## 问题反馈与参与

- 遇到问题请用 [Bug 报告模板](https://github.com/tyz2028/nexuscontrol/issues/new/choose)，并尽量附上 `nexuscontrol doctor` 输出、复现步骤和截图（界面问题请附当前页面截图与浏览器控制台报错）。
- 功能建议走 [Feature 请求模板](https://github.com/tyz2028/nexuscontrol/issues/new/choose)；安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告。
- 贡献流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)，变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。

## 已知限制与排查

- **数据归属**：本地模式数据只在 `NEXUS_DATA_DIR`；登录态仅存 HttpOnly Cookie，不写 localStorage；API Key 加密后不回显。
- **忘记主密码**：只能用初始化/改密时展示的恢复密钥重置；两者都丢失则凭证密文不可恢复（无后门）。
- **公网暴露**：绑定 `0.0.0.0` 时未设置强 `NEXUS_ADMIN_PASSWORD` 会直接拒绝启动；`doctor` 会检查暴露面并提示。
- **隧道**：Quick Tunnel 是 Cloudflare 提供的临时随机域名，进程重启后 URL 会变化；需要固定域名请改用自建反代或 Cloudflare 命名隧道。共享出口 IP 可能被 Cloudflare 临时限流（429），稍后重试即可。
- **翻译降级**：未配置后端或回译失败时只显示原文与原因。
- **限流**：匿名端点与认证端点限额可分别用 `NEXUS_RATE_AUTH_PER_MIN`、`NEXUS_RATE_PUBLIC_PER_MIN` 调整；反代后请设置 `NEXUS_TRUST_PROXY`。
- **故障注入**：`NEXUS_FAULT_INJECT=translate_down,gateway_timeout,notifier_fail,crash_in_step`。

## 许可证

[MIT](LICENSE)

---

## v0.4.0 详细使用手册

### 后台守护命令表

| 命令 | 作用 |
| --- | --- |
| `nexuscontrol` 或 `nexuscontrol server` | **默认后台启动**服务端守护进程（默认 `0.0.0.0:8080`），父进程立即退出，日志写入 `<dataDir>/nexus-server.log` |
| `nexuscontrol server --port 9000 --bind 127.0.0.1` | 指定端口与监听地址后台启动 |
| `nexuscontrol server --foreground`（或 `--port 0`） | 前台运行，日志输出到当前终端（供 systemd / Docker / 调试使用） |
| `nexuscontrol status` | 检查 PID 存活状态、PID 文件与日志大小、输出最近几行日志；未运行退出码为 3 |
| `nexuscontrol logs -n 200` / `nexuscontrol logs -f` | 查看日志末尾 / 500ms 轮询持续跟踪日志 |
| `nexuscontrol stop` | 优先停止整个后台进程组（`SIGTERM`），8 秒未退出自动升级 `SIGKILL` 清理残留子进程 |
| `nexuscontrol start` | 等同后台启动（兼容习惯用法） |
| `nexuscontrol client --daemon --server http://<服务端>:8080` | 轻客户端以后台守护方式运行 |
| `nexuscontrol restore-providers` | 无需登录/密码，离线恢复所有「原生配置接管」写入过的客户端配置文件 |

PID 与日志位置跟随 `NEXUS_DATA_DIR`（未设置时默认数据目录）。Dockerfile、`scripts/install.sh` 生成的 systemd 单元、`npm start` 与 Android 本地运行时均已显式传入 `server --foreground`，避免与容器/系统服务管理器发生「双重后台化」冲突。

### 智能体接管（Agent Takeover）

- 侧栏「**智能体接管**」实时显示 19 个编码工具的已安装/未安装状态、版本号与可执行文件路径。
- **隔离会话接管（默认推荐）**：点击「隔离接管预览」可查看脱敏后的环境变量（Token 显示 `********`）与隔离配置文件路径；点击「拉起会话」或展开卡片内表单即可指定模型供应商、模型、工作目录与 CLI/ACP 模式在后台拉起任务。不会污染你日常的 `~/.claude` 或 `~/.codex`。
- **原生配置接管**：切到「原生配置接管」标签，选择 Agent 与模型供应商点击写入。支持 Claude Code、Codex、CodeBuddy、ZCode、DeepSeek Harness 等。写入前会完整备份原文件字节与权限，之后可在列表里单个恢复或「一键全部恢复原配置」。Codex 自动写入 `wire_api = "responses"`（新版 Codex 已移除 chat wire_api），Codex 外部终端原生读取 `experimental_bearer_token`。
- 外部机器也可直接把 `http://<Nexus地址>:8080/v1` 配进任意 OpenAI/Anthropic 兼容工具：NexusControl 网关已升级为工具调用感知桥（`ToolAwareBridge`），保留 OpenAI `tools`/`tool_calls`、Anthropic `tool_use`/`tool_result` 原生透传、跨协议工具块互转，以及 Codex Responses API 与 Chat Completions 之间的工具调用桥接。
- 详细说明：[docs/agents-and-bots.md](docs/agents-and-bots.md)。

### 工作技能（Skills）与 BOT 常驻团队

- 「**工作技能**」页可一键安装 12 个内置技能，也可粘贴 GitHub 目录链接、原始 `SKILL.md` 链接或压缩包链接导入。安装后在「管理与同步」勾选客户端复选框即可一键写入 8 种工具的技能目录（如 `~/.claude/skills`、`~/.codex/skills`、`~/.codebuddy/skills`、`~/.zcode/skills` 等），支持附加自定义目录。
- 「**BOT 协作**」页创建的 BOT 是一个**常驻、能接管其他编码智能体的智能体**，而不是聊天框：
  1. 选择接管目标（如 Codex / Claude Code / CodeBuddy / ZCode / DSH，或内置模型网关）、模板（编码、代码审查、PR、运维巡检、CI 修复、日报）与挂载技能；
  2. 填写 `workingDir` 和「授权目录白名单」，BOT 只能在这些真实路径内执行；
  3. 在 BOT 详情里发消息，NexusControl 会把 `SOUL.md` 人格、挂载技能正文与 `MEMORY.md` 记忆一起注入提示词，拉起底层 CLI/ACP 执行任务并把结果回写到对话与记忆里；
  4. BOT 回复中输出 `/handoff @成员slug 任务` 可发起自主接力——**默认拒绝未授权委派**，必须在「委派授权」里授予 Grant（read_only / workspace / custom）后才会执行并记录审计。你也可以在输入框第一行直接输入 `/handoff @成员 任务` 显式发起委派；
  5. 支持多 BOT 群组（并行/串行/协调者/独立评审四种模式与 `@成员`/`@everyone` 提及）、跨机器 HTTP 委派、定时计划（间隔分钟或每日 HH:MM）以及 Webhook / Telegram 消息渠道。
- 详细说明：[docs/agents-and-bots.md](docs/agents-and-bots.md) 与 [docs/plugins-and-skills.md](docs/plugins-and-skills.md)。

### 插件市场（一键安装）

侧栏点「**插件市场**」（或旧「插件运行时」页顶部跳转按钮）即可进入：

- **精选原生工具**：12 款零权限工具（JSON 格式化、CSV 转换、文本 Diff、SHA-256、正则测试、颜色/单位换算、Markdown 大纲、提示词模板、集合运算等）离线秒装，免权限审批，装完点「调用工具」即可使用。
- **Octopus 官方市场**：自动连 `https://octoterm.si/v1/plugins/catalog` 拉取在线 36+ 插件与主题（支持搜索、分类筛选、下载量与风险标签展示），下载包强制 SHA-256 校验、Zip Slip 防护后安装。官方 ESM 插件在独立子进程的 `vm.SourceTextModule` 沙箱桥中运行（内置官方 `octopus-sdk.js` 桥接层与离线 vendor 副本），支持调用其注册的 MCP 工具；主题插件可一键导入主题色板并全局应用。

### GitHub 连接与 Git 工作台

- 侧栏「**GitHub**」支持两种登录方式：**Personal Access Token**（推荐，Token 用 DEK 加密存库，永不回显明文）与 **OAuth 设备码登录**（填 OAuth App Client ID 生成设备码去 github.com/login/device 授权）。
- 连接后可浏览/创建仓库、处理 Issues（创建/评论/关闭）、Pull Requests（创建/合并）、查看与重跑 GitHub Actions、创建 Releases。
- 本地 Git 工作台支持安全 `git clone`（Token 只通过 `http.extraheader` 环境变量传给 git 子进程，`.git/config` 与命令行参数里都没有 Token）、查看状态与分支、提交、Worktree 增删与在线编辑文件，路径严格限制在工作区根目录内。
- Webhook 地址 `/webhook/github` 支持 `X-Hub-Signature-256` HMAC 验签，可绑定任意 BOT 在收到新 Issue、新 PR、CI 失败或 Push 时自动唤醒处理。
- 详细说明：[docs/github.md](docs/github.md)。

### 部署到 Vercel 与 Cloudflare Workers / Containers

- **Vercel（一键部署）**：点下方按钮或导入仓库即可部署：

  [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/import?s=https://github.com/tyz2028/nexuscontrol)

  部署后在 Vercel 项目环境变量中添加 `NEXUS_SERVER_URL`（你常驻 NexusControl 源站的 HTTPS 地址），重新部署即可通过 Vercel 域名访问完整控制台与网关。Vercel Functions 无持久本地磁盘和常驻子进程，因此采用「Serverless 反向代理 + 常驻源站」架构。
- **Cloudflare Workers 边缘版（D1 + Web Crypto）**：仓库内置 `deploy/cloudflare/` 边缘版（Web Crypto PBKDF2 登录、AES-GCM 加密供应商 Key 存 D1、`/v1/chat/completions` 与 `/v1/messages` 原生流式网关、Octopus 代理、内置网页控制台）。
  - 在 GitHub 仓库 Secrets 配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`（可选 `NEXUS_MASTER_KEY`、`NEXUS_GATEWAY_API_KEY`）后，到 **Actions → Deploy Cloudflare Workers (D1 Edge Edition)** 手动运行即可自动建 D1、跑迁移并上线。
  - 也可本地执行 `cd deploy/cloudflare && npx wrangler@3 deploy`。
- **Cloudflare Containers（完整版服务端）**：完整服务端依赖本地 SQLite 与 `child_process`，无法直接放进纯 Worker Isolate；可在 Cloudflare Containers 中直接运行 `ghcr.io/tyz2028/nexuscontrol:v0.4.0` 完整镜像。
- 详细对比与排障：[docs/cloudflare-and-vercel.md](docs/cloudflare-and-vercel.md)。

### v0.4.0 新增文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/agents-and-bots.md](docs/agents-and-bots.md) | 19 个智能体目录、原生/隔离接管细节、ACP 权限与文件沙箱、BOT 人格/记忆/目录白名单/委派授权/群组/定时与渠道 |
| [docs/plugins-and-skills.md](docs/plugins-and-skills.md) | 12 个原生工具清单、Octopus 官方市场与 VM 沙箱桥、主题一键应用、SKILL.md 规范与 8 目标同步表 |
| [docs/github.md](docs/github.md) | PAT 与 OAuth 设备码、Issues/PR/Actions/Releases、Token 不落盘的安全 git 操作与 Worktree、Webhook 触发 BOT |
| [docs/cloudflare-and-vercel.md](docs/cloudflare-and-vercel.md) | Vercel、Workers Isolate 与 Cloudflare Containers 能力边界、一键按钮、Secrets 配置与 Wrangler 命令 |
