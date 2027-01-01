# NexusControl

[![CI & Release](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml/badge.svg)](https://github.com/tyz2028/nexuscontrol/actions/workflows/release.yml)
[![Latest Release](https://img.shields.io/github/v/release/tyz2028/nexuscontrol?display_name=tag)](https://github.com/tyz2028/nexuscontrol/releases/latest)

自托管 Agent 控制台——**控制层，不是渲染层**。把 Agent 基础设施（模型路由、多 Agent 编排、权限矩阵、凭证与密钥、通知、监控、定时任务、外观与吉祥物）搬进一个可自托管的 Web 控制台，终端 Agent 保持原生能力。

> 状态：阶段 0 → 阶段 13 的核心可运行实现，单元测试 67 项 + Playwright E2E 5 项全绿，Docker 一键部署已验证。未完成部分见下方「阶段完成度」，不粉饰。

---

## 快速开始

### 方式一：Docker 一键部署（阶段 12）

```bash
git clone https://github.com/tyz2028/nexuscontrol.git && cd nexuscontrol
cp .env.example .env          # 按需修改 NEXUS_PORT / NEXUS_ADMIN_PASSWORD / NEXUS_BIND
./deploy.sh up                # 构建镜像并启动，等待 /healthz 通过
# 打开 http://localhost:8080
```

> 也可以直接使用自动发布的发行版：到 [Releases](https://github.com/tyz2028/nexuscontrol/releases/latest) 下载 `nexuscontrol-vX.Y.Z.tar.gz`（附 `.sha256`），或 `docker pull ghcr.io/tyz2028/nexuscontrol:vX.Y.Z`。

- 默认只绑定 `127.0.0.1:8080`；设 `.env` 的 `NEXUS_BIND=0.0.0.0` 时**必须**同时设置 `NEXUS_ADMIN_PASSWORD`（至少 10 位且含字母与数字），否则 `deploy.sh` 与进程都会拒绝启动。
- `NEXUS_ADMIN_PASSWORD` 只用于非交互初始化：设置后跳过首次启动向导并记审计日志；初始化的主密码仅首次生效，之后在控制台内修改（re-key）。
- 其它命令：`./deploy.sh logs | status | down | backup | restore <file>`。

### 方式二：本地开发

```bash
npm install
npm run dev        # tsx watch，默认 http://127.0.0.1:8080，数据在 ./data
# 或
npm run build && npm start
```

首次访问进入设置向导：选择「本地使用」→ 设置主密码 → 保存**恢复密钥**（只显示一次）→ 进入总览。

### 自动发布

每次向 `main` 推送代码，GitHub Actions 会自动跑校验、递增版本号、打包 `nexuscontrol-vX.Y.Z.tar.gz`、推送 GHCR 镜像并创建 GitHub Release（无需手动打 tag，也无需配置个人令牌）。版本策略、产物说明与回滚方式见 [`docs/ci-cd.md`](docs/ci-cd.md)。

### 测试与压测

```bash
npm test                        # vitest：67 项单测/集成（含真实子进程 SIGKILL 崩溃恢复、re-key 耗时、备份拒绝）
npm run test:e2e                # Playwright（使用系统 Chromium，可设 CHROMIUM_PATH）
npm run loadtest -- --base=http://127.0.0.1:8099 --sessions=10 --minutes=0.4
```

---

## 核心能力地图

| 模块 | 入口 | 说明 |
| --- | --- | --- |
| 首次启动与模式 | 登录页向导 | 本地使用 / 连接服务器（探测健康检查 + TLS + 认证预检，失败给明确原因） |
| 密钥管理 | 设置与安全 | Argon2id(64MiB,t=3,p=4) → KEK → 包裹随机 DEK；改密重新加密全部凭证；恢复密钥重置 |
| 状态机 | 任务与 Agent | Task / Run / Step 三层枚举，幂等键，崩溃恢复策略 rerun/skip/fail |
| 通知 | 设置与安全 / Notifier | at-least-once、退避 1m/5m/30m、超 3 次死信、可重投；SSE 实时推送 |
| 模型与协议 | 模型与协议 | 供应商绑定（AES-256-GCM）、协议翻译网关（OpenAI ↔ Anthropic ↔ Ollama）、路由表、三层提示词、权限矩阵 |
| 翻译 | 模型与协议 | LibreTranslate 兼容后端、回译校验、失败只显示原文 + 提示 |
| 多 Agent 编排 | 任务与 Agent | Boot 编排器拆解 规划→编码→审查、角色路由、人设五层结构、SSE 状态驱动吉祥物 |
| 福利聚合 | 福利聚合 | 官方 API → 浏览器接管 → 不支持三档降级，按时区日切，有效期分档 |
| 监控与定时 | 监控与定时 | RSS/CPU/内存/磁盘/任务/通知指标，五阶段定时任务（采集→分析→汇总→通知→归档） |
| 外观与吉祥物 | 外观中心 | CSS 变量契约主题（切换不刷新）、背景图魔数校验、五态吉祥物、自定义包校验、匿名配置白名单过滤 |
| 安全 | 全局 | 无默认凭据、HttpOnly Cookie + CSRF/Origin、限流、webhook HMAC 签名、设备授权流、审计日志 |

界面：暗色卡片式仪表盘，桌面左侧导航 + 右侧内容区，移动端（≤820px）底部 Tab；UI 支持中/英文切换。

---

## 阶段完成度（如实记录）

| 阶段 | 状态 | 已交付 | 未交付 / 偏差 |
| --- | --- | --- | --- |
| 0 ADR | ✅ 完成 | `docs/adr/001`–`010` 全部定稿 | — |
| 1a 骨架+模式+密码+WAL | ✅ 基本完成 | 首次设密、本地/远程探测、端口冲突提示、WAL+busy_timeout=5000、单写者队列、响应式 UI、崩溃重启数据保留 | PostgreSQL 迁移脚本未提供；「远程模式」目前是探测引导，不是跨实例反向代理 |
| 1b 状态机+Notifier+ER+边界 | ✅ 完成 | 三层状态机/幂等/崩溃恢复（单测含真实 SIGKILL 子进程）、Notifier 契约+死信+重投、SSE、审计（格式/保留/查询）、ER 与进程边界文档 | 审计保留清理目前是库方法（未挂定时器），阶段 7 落地时接入 |
| 1.5 密钥管理 | ✅ 完成 | Argon2id、全量重加密 re-key（实测 < 1s，阈值 5s）、恢复密钥、会话/设备令牌撤销、备份密码不匹配显式拒绝 | — |
| 2 模型与协议层 | 🟡 部分 | 图形化绑 Key 即存即用、凭证加密不回显、协议转换与网关调用/超时错误、路由表、三层提示词合并+变量+损坏层降级、翻译与回译降级 | 未接 Claude Code / Codex 客户端壳；思考深度/模式未按会话持久化（`chat_sessions` 表已建未接 API/UI）；模型级提示词「管理员锁定」目前靠权限矩阵约束而非独立锁字段 |
| 3 多 Agent 编排 | 🟡 骨架 | Boot 编排器、角色路由、Task/Run/Step 复用、人设五层 CRUD/导出、权限矩阵联动、SSE 状态→吉祥物情绪 | 浏览器 CDP 接管（复用已登录 Chrome、串行降级/并行编排）未实现；跨进程独立 Agent 进程未落地（当前为单进程编排 + 可插拔执行器） |
| 4 基础设施管理 | 🟡 部分 | 端口冲突检测、绑定/暴露策略、统一 ingress（限流、Origin/CSRF、webhook HMAC 验签）、部署文档 TLS 终止说明 | SSH 模块、节点调度、CF 隧道、systemd 单元未实现 |
| 5 可观测性与福利 | 🟡 部分 | 用量聚合（模型/项目/缓存命中）、福利聚合降级三档+时区日切+有效期分档、监控页、通知走统一抽象 | 预算预警规则引擎未做；浏览器接管领取未接（阶段 3 依赖） |
| 6 外部服务连接 | ⬜ 未开始 | 权限矩阵已预留 `external_services` 能力位 | 邮箱/GitHub MCP/Vercel/Cloudflare 连接器均未实现 |
| 7 扩展与插件 | ⬜ 未开始 | ADR-002 定稿 | Skills 安装中心、插件子进程运行时、三档安全模式、应用挂载未实现 |
| 8 权限/外观/粘性 | 🟡 部分 | 三维权限矩阵（默认拒绝 403）、设备授权流（approve/poll/撤销）、匿名端点白名单过滤、外观中心、webhook 多平台入口、中英 UI | IM 适配器（Telegram/飞书）仅注册渠道占位，无实际收发；外部 IM 测试依赖真实凭据 |
| 9 监控与定时任务 | 🟡 部分 | 控制台指标、五阶段定时任务、断点续跑（复用状态机恢复）、通知集成、压测报告（峰值 116.9MiB） | 「告警一键拉起 Agent 排查」未做独立入口；Beszel/Netdata 仅为部署模板（`compose.infra.yml` profile），未深度集成其 API |
| 10 数据生命周期 | 🟡 部分 | VACUUM INTO 一致性快照、恢复前快照+失败回滚、主密码不匹配 409+指引、schema 版本记录 | S3/WebDAV 多目标、保留策略、一键迁移、选择性恢复、pg_dump 未实现 |
| 11 终端适配与安卓更新 | ⬜ 未开始 | — | PTY/ACP 适配层、安卓更新渠道策略均未实现 |
| 12 Docker 一键部署 | ✅ 完成 | 多阶段 Dockerfile、compose `include` 拆分、deploy.sh、健康检查、mem_limit 256m、绑定/密码强约束、数据卷 | 沙箱内 `docker stats` 读数为 0（cgroup 限制），内存以 `/api/system/metrics` 与压测为准，需在真实宿主机复核 |
| 13 外观与吉祥物 | ✅ 完成 | 全套外观 API、背景魔数+5MB+sha256、主题 CSS ≤100KB/禁 @import/禁外链、五态吉祥物+情绪映射、自定义包校验与拒绝、匿名过滤黑/白名单断言 | 自定义吉祥物包仅支持 JSON（未做 zip 解包）；Lottie 仅做外链拒绝校验，未做播放器 |
| 14 插件标准仓库 | ⬜ 未开始 | ADR-004/008 定稿 | 包结构、生命周期、市场索引、Ed25519 验签、内置插件均未实现 |

**参照实现说明**：本次在受限网络环境中执行，GitHub 源码抓取未成功，因此没有逐行核对 Octopus / OpenSquad / CC Switch UI 等项目的源码；借鉴点按规格描述落地（如 CC Switch UI 的 REST+SSE 面板形态、WorkFLowWeave 的分层提示词与五阶段编排、Agent Skills 的渐进披露与目录约定、Beszel 的指标口径与只读 MCP 边界），架构决策与偏差记录在 ADR 中。建议后续补一轮源码级核对再迭代阶段 6–8。

---

## 目录结构

```
docs/adr/               ADR-001..010 与索引
docs/architecture.md    进程边界、ER 草图、状态机、API 概览
docs/audit-log.md       审计日志格式、保留期限、查询接口
docs/deployment.md      部署、TLS 终止、反代信任边界、故障排查
docs/loadtest-report.md 压测报告（ADR-010）
docs/ci-cd.md           CI/CD 与自动发布（版本策略、产物、Secrets、回滚）
.github/workflows/      release.yml：校验 + 自动发布（Release + GHCR）
src/server/             后端（TypeScript，ESM）
  app.ts                路由/中间件/SSE/静态资源
  db.ts                 迁移、WAL、单写者写队列
  crypto.ts / keys.ts   Argon2id、AES-256-GCM、re-key、恢复密钥
  auth.ts               首次设密、会话、设备授权
  state.ts              Task/Run/Step 状态机与崩溃恢复
  notifier.ts           Notifier 契约、退避、死信
  gateway.ts            协议转换、路由表、用量
  prompts.ts            三层提示词
  translate.ts          翻译与降级
  permissions.ts        三维权限矩阵
  orchestrator.ts       Boot 编排器、人设
  uiconfig.ts           外观、主题、吉祥物、匿名过滤
  backup.ts             VACUUM INTO 备份与恢复
  scheduler.ts          五阶段定时任务
  checkins.ts           福利聚合
  ingress.ts            限流、Origin/CSRF、webhook 签名
  probe.ts              服务器连通性探测
src/web/                零构建 SPA（index.html + assets/app.js + styles.css）
tests/unit/             vitest（67 项）
tests/e2e/              Playwright（5 项）
scripts/                压测、构建辅助
```

## 已知限制与排查

- **数据归属**：本地模式数据只在 `NEXUS_DATA_DIR`；登录态仅存 HttpOnly Cookie，不写 localStorage；API Key 加密后不回显。
- **忘记主密码**：只能用初始化/改密时展示的恢复密钥重置；两者都丢失则凭证密文不可恢复（无后门），备份也无法恢复，恢复时会显式拒绝并给指引。
- **翻译降级**：未配置 `NEXUS_TRANSLATE_BACKEND` 或后端不可达/回译失败 → 只显示原文与原因，不显示半成品。
- **监控失联**：指标接口异常时页面仅标灰提示，不阻塞其他功能。
- **限流**：匿名端点 60 req/min/IP；登录等认证端点 20 req/min/IP；API 600 req/min/IP（压测可用 `NEXUS_RATE_API_PER_MIN` 提高）；响应按 IP 维度统计，反代后请设置 `NEXUS_TRUST_PROXY`。
- **故障注入**：`NEXUS_FAULT_INJECT=translate_down,gateway_timeout,notifier_fail,crash_in_step`，用于验收失败/降级路径（E2E 与单测均覆盖）。
