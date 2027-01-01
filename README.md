# NexusControl

<p align="center"><img src="docs/assets/cover.png" alt="NexusControl 封面" width="100%" /></p>

[![CI & Release](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml/badge.svg)](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml)
[![Latest Release](https://img.shields.io/github/v/release/tyz2028/nexuscontrol?display_name=tag)](https://github.com/tyz2028/nexuscontrol/releases/latest)
[![npm](https://img.shields.io/npm/v/nexuscontrol)](https://www.npmjs.com/package/nexuscontrol)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)

自托管 Agent 控制台——**控制层，不是渲染层**。把 Agent 基础设施（模型路由、多 Agent 编排、权限矩阵、凭证与密钥、通知、监控、定时任务、插件运行时、内网穿透、远程节点、Web 终端、外观与吉祥物）搬进一个可自托管的 Web 控制台，终端 Agent 保持原生能力。

> 状态：v0.2.0。单元/集成测试 80 项、Playwright E2E 11 项全绿；支持 npm / Docker / deb / rpm / Linux 预构建包 / Windows 安装器与便携包 / macOS / Android APK / iOS / 鸿蒙（ArkTS 源码）/ PWA。未交付与偏差在「阶段完成度」里如实列出，不粉饰。

---

## 快速开始

```bash
# 任何装了 Node.js 22+ 的机器（Linux / macOS / Windows）
npm install -g nexuscontrol
NEXUS_ADMIN_PASSWORD='你的强密码123' nexuscontrol --tunnel
# 控制台绑定 0.0.0.0，并自动下载 cloudflared 获得一个 https://xxx.trycloudflare.com 公网地址
```

> npm 12+ 默认拦截依赖的安装脚本，首次安装建议加上 `--allow-scripts=better-sqlite3,ssh2,cpu-features`；即使没加，`nexuscontrol` 首次启动也会自动补装 better-sqlite3 的预编译二进制。

```bash
# Linux / macOS 一键脚本（自动选择 deb / rpm / npm / 预构建 tar.gz）
curl -fsSL https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.sh | sh -s -- --tunnel

# Windows PowerShell（npm 或便携 zip 包并写入 PATH）
irm https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.ps1 | iex
```

```bash
# Docker
docker run -d --name nexus -p 8080:8080 \
  -e NEXUS_ADMIN_PASSWORD='你的强密码123' \
  -v nexus-data:/data ghcr.io/tyz2028/nexuscontrol:latest
```

首次访问进入设置向导：选择「本地使用」→ 设置主密码 → 保存**恢复密钥**（只显示一次）→ 进入总览。
仅本机使用不要加 `--tunnel`；给公网访问反过来必须设置 `NEXUS_ADMIN_PASSWORD`（至少 10 位且含字母与数字），否则进程拒绝启动。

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
| Android 7.0+ | `nexuscontrol-vX.Y.Z-android.apk` | 原生 WebView 客户端，debug 签名可直接侧载，填服务器地址即可 |
| iOS 16+ | `nexuscontrol-vX.Y.Z-ios-unsigned.ipa` | 未签名包需自签；更简单的做法是 Safari 打开控制台「添加到主屏幕」走 PWA |
| HarmonyOS | `nexuscontrol-vX.Y.Z-harmony-source.zip` | ArkTS 工程源码，DevEco Studio 打开签名构建 HAP |
| 浏览器 / 桌面 | PWA | 控制台自带 manifest + Service Worker，可离线打开壳并安装为应用 |
| Docker | `ghcr.io/tyz2028/nexuscontrol:X.Y.Z` | 见上方 `docker run` |

各平台详细步骤、签名说明与自行打包方式见 [`docs/platforms.md`](docs/platforms.md)。

---

## 功能总览

| 模块 | 入口 | 说明 |
| --- | --- | --- |
| 首次启动与模式 | 登录页向导 | 本地使用 / 连接服务器（健康检查 + TLS + 认证预检，失败给明确原因） |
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

界面：暗色卡片式仪表盘，桌面左侧导航 + 右侧内容区，移动端（≤820px）底部 Tab；中/英文切换。

### 界面截图

| 总览 | 插件运行时与市场 |
| --- | --- |
| ![总览](docs/screenshots/03-dashboard.png) | ![插件](docs/screenshots/11-plugins.png) |
| **基础设施（隧道 / SSH / 节点 / 连接器）** | **运维（预算 / 保留 / 备份 / 终端 / 诊断）** |
| ![基础设施](docs/screenshots/12-infra.png) | ![运维](docs/screenshots/13-ops.png) |
| **移动端插件页** | **移动端运维页** |
| ![移动端插件](docs/screenshots/14-mobile-plugins.png) | ![移动端运维](docs/screenshots/15-mobile-ops.png) |

更多截图（首次向导、恢复密钥、模型、任务、监控、外观、设置、移动端总览）见 [`docs/screenshots`](docs/screenshots)。

> 产品介绍页：[`site/index.html`](site/index.html)（单文件静态页，浏览器直接打开即可，也可部署到 GitHub Pages）。风格参照 WorkBuddy 介绍页的分区叙事，并融合 FluentPy / mochi-compose 的 Fluent 云母与 Mochi 软糖视觉语言。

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
