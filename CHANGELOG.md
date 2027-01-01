# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，每个版本由 GitHub Actions 自动发布到 npm、GitHub Releases 与 GHCR。

## [0.4.0] - 2027-01-01

### 新增（对应用户 6 大需求一次交付）

- **后台守护启动（不再前台刷屏）**：新增 `src/server/daemon.ts` 并接入 CLI。直接运行 `nexuscontrol` 或 `nexuscontrol server` 默认派生脱离终端的后台守护进程并立即返回，自动打印 PID、访问地址、日志路径与停止命令；PID 文件（0600）与 `nexus-server.log` 存于数据目录，识别僵尸进程并轮询 `/healthz` 确认启动就绪。新增 `status`（未运行退出码 3）、`logs`（`--lines/-n` 与 `--follow/-f`）、`stop`（优先进程组 SIGTERM，超时升级 SIGKILL，Windows 用 taskkill）与 `client --daemon`。Dockerfile、`scripts/install.sh`（systemd）、`npm start`、Playwright 与 Android `LocalRuntimeService` 统一改为显式传入 `server --foreground` 由系统托管。
- **智能体接管中心（参考 Octopus 原生接管实现）**：新增 `agent-catalog.ts`（19 个编码 Agent 规格）、`agent-takeover.ts`、`agent-gateway.ts`、`agent-runner.ts` 与侧栏「智能体接管」页。
  - 覆盖 Codex、Claude Code、ZCode、CodeBuddy、DeepSeek Harness、OpenCode 及 13 个主流工具的可执行文件扫描、`--version` 探测、ACP 可用性判断与固定安全的一键安装 CLI 任务。
  - **会话隔离接管**：在 `<dataDir>/agent-homes/` 生成独立配置（Claude `CLAUDE_CONFIG_DIR`/`ANTHROPIC_BASE_URL`、Codex `CODEX_HOME` 强制 `wire_api="responses"` 与 `catalog.json`、ZCode 官方 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` schema、CodeBuddy `models.json`、DSH `DSH_HOME` YAML patches 与 `.env`），预览接口对 Token/Key 全部脱敏。
  - **原生配置写入与可逆恢复**：按 Octopus 原生格式写入真实配置文件（含 Codex `experimental_bearer_token`、CodeBuddy 按模型 id 替换保留其他模型与原有 TOML MCP 段），写入前备份原始字节快照与权限并记录 SHA-256；支持单个恢复、一键全部恢复，以及无需密码的 `nexuscontrol restore-providers` 离线恢复。
  - **工具级模型网关 `ToolAwareBridge`**：OpenAI Chat 与 Anthropic Messages 原生透传 tools/tool_calls/tool_use 与 SSE，跨协议双向转换工具块；Codex `/v1/responses` 对支持 Responses 的上游原生透传，其余自动桥接 Chat Completions 并转换回 Responses JSON 或 SSE 事件流；上游返回 JSON 而客户端要求 stream 时自动合成 SSE。
  - **后台执行器**：支持 CLI 无头（模板占位或 stdin 传提示词）与 ACP v1 stdio ndjson 会话（initialize → session/new → session/prompt，权限请求按只读/允许策略自动应答，`fs/*` 读写强制限制在 cwd 内），输出实时保存并落盘 `<dataDir>/agent-runs/*.log`。
- **工作技能库（Skills，对齐 Octopus `SKILL.md`）**：新增 `skills.ts` 与侧栏「工作技能」页。12 个内置技能一键安装（单个或全部），支持手动保存用户级/项目级 `SKILL.md`、URL/GitHub 目录链接/zip/tar.gz 导入（SSRF 校验、Zip Slip 防护、可选 SHA-256 与私有仓库 GitHub Token），并原子同步到 Claude、Codex、CodeBuddy、ZCode、Cursor、Gemini、Copilot、Agents 共 8 个技能目录及自定义目录。
- **常驻 BOT 团队（接管其他智能体的智能体）**：新增 `bots.ts` 与侧栏「BOT 协作」页。独立目录写入 `SOUL.md` 与 `MEMORY.md` 并每次运行从磁盘读取；支持接管指定编码 CLI/ACP（强制 `authorizedRoots` realpath 目录白名单防越权）或内置模型网关（注入 SOUL、记忆摘录与挂载技能正文）；`/handoff` 自主接力默认要求有效 Grant 授权并写审计（用户显式 `/handoff` 可直接执行），支持跨机 HTTP 委派（Bearer Token 鉴权入站）、多 BOT 群组四种协作模式与提及解析、定时计划（间隔分钟/每日 HH:MM，防重入）、Webhook 渠道与 Telegram `getUpdates` 轮询渠道。
- **插件双市场与 Octopus 官方生态兼容**：升级 `plugins.ts`、新增 `builtin-plugins.ts`、`octo-plugin-host.mjs` 与侧栏「插件市场」页（旧「插件运行时」页顶部也加入口）。12 款零权限原生工具离线一键安装免审批即调；对接 `https://octoterm.si/v1/plugins/catalog` 在线 36+ 插件与主题，支持搜索/分类/权限与风险标签，SHA-256 强校验、同源与 HTTPS 策略、防 Zip Slip 与体积上限。内置官方 `octopus-sdk.js`（附 MITNC-1.1 许可证与 `THIRD_PARTY_NOTICES.md` 及 Node 22 base64 polyfill），在 `--experimental-vm-modules` 子进程的 `vm.SourceTextModule` 沙箱内运行官方 ESM 插件，桥接 storage/config/net.fetch/timer/process 白名单/fs 沙箱/mcp/commands/exports 与主题导入（一键写入外观中心并全局应用）。`GET /api/skills` 保留原插件技能列表语义（新技能库走 `/api/skill-library`），向后兼容。
- **GitHub 连接与 Git 工作台**：新增 `github.ts` 与侧栏「GitHub」页。支持 PAT（DEK 加密存 `credentials`，验证 `/user` 后入库）与 OAuth Device Flow；支持仓库列表/创建、Issues 创建/评论/关闭、PR 创建/合并、Actions 运行与重跑、Releases 创建；本地 `git clone` 通过 `GIT_CONFIG_*` extraheader 环境变量注入 Token（不出现在 argv 或 `.git/config`），支持状态/分支/提交/Worktree/工作区文件浏览与编辑（路径白名单校验）；`/webhook/github` 对原始 body 做 HMAC-SHA256 验签并可自动触发指定 BOT。
- **Vercel 与 Cloudflare Workers / Containers 适配**：根目录新增 `vercel.json` 与 `api/index.ts`（流式反向代理到 `NEXUS_SERVER_URL`，透传 Cookie/SSE/方法，缺配置时返回清晰指引页与 JSON 错误码）；新增 `deploy/cloudflare/`（纯 Web 标准 Worker + D1 迁移 SQL + `wrangler.toml` + 内置网页控制台 + 一键部署脚本 + `.github/workflows/deploy-cloudflare.yml` 手动触发工作流），使用 Web Crypto PBKDF2 登录与 AES-GCM 加密供应商 Key，支持 `/v1/models`、`/v1/chat/completions`、`/v1/messages` 网关与 Octopus 代理。

### 测试、文档与体验改进

- 新增 `tests/unit/v040.test.ts`（12 项）与 `tests/e2e/v040.spec.ts`（5 项），修复兼容旧测试：`/api/skills` 继续返回插件技能列表，新技能库 API 统一在 `/api/skill-library`；v0.3.0 E2E 启动参数补 `--foreground`。全量单元测试 **100/100**、Playwright E2E **20/20** 通过。
- 前端修复工具调用参数草稿在后台异步重绘时被清空的问题（输入实时同步草稿到状态）；原生工具结果若为格式化 JSON 字符串则自动解析美化展示。
- 新增 `docs/agents-and-bots.md`、`docs/plugins-and-skills.md`、`docs/github.md`、`docs/cloudflare-and-vercel.md`，大幅扩充 `README.md` 使用手册与 `site/index.html`（v0.4.0 新特性卡片、新页面截图、Vercel 一键部署按钮与 Cloudflare 部署说明）。

## [0.3.0] - 2027-01-01

### 新增

- **一体化服务端 + 轻客户端拆分**：CLI 新增 `nexuscontrol server`（默认子命令，整合全部服务端能力，默认绑定 `0.0.0.0:8080`，支持 `--port` / `--bind`）与 `nexuscontrol client`（轻客户端，默认 `127.0.0.1:8081`，支持 `--server` 指定默认远端；本地只提供静态壳与反向代理，支持页面内切换服务端地址，或切回本机本地运行）。
- **默认凭据引导**：首次启动自动以 `root` / `123456` 初始化并落库 `default_credentials` 标记；登录页默认回填用户名 `root`，登录后顶部显示改密提醒横幅；支持登录后在「设置与安全」一并修改用户名与强密码，改密后清除默认标记。设 `NEXUS_DEFAULT_CREDENTIALS=0` 可恢复首次设密强密码向导；提供 `NEXUS_ADMIN_PASSWORD` 时优先采用环境变量强密码。
- **Octopus（章鱼终端）原生登录与云主机接管**：新增 `src/server/octopus.ts` 与「云主机」页——实现 P-256 ECDSA（IEEE-P1363）设备密钥签名协议，支持设备码授权登录（自动轮询）、邮箱验证码、GitHub/Google OAuth、导入 Token 四种方式；Token 加密存储并自动刷新；登录后可查看与管理云主机（开机/唤醒、休眠、重置、创建实例、生成端口预览链接）、检测官方服务可达性、一键把 Octopus AI 网关接入模型供应商（OpenAI / Anthropic 协议）。
- **额度池**：新增 `src/server/quota.ts` 与「额度池」页——聚合 Octopus 钱包/积分额度与本地各模型供应商的调用量、配额使用情况，支持手动填写上游总额度与单位并持久化。
- **多服务商预设与模型拉取**：新增 `src/server/providers-presets.ts`（16+ 服务商预设：OpenAI、Anthropic、DeepSeek、Moonshot、OpenRouter、智谱、通义、Groq、SiliconFlow、Mistral、Ollama 等）与 `GET /api/providers/presets`、`POST /api/providers/:id/fetch-models`，支持一键添加预设供应商、从上游拉取真实模型列表回填。
- **外部统一网关**：新增 `src/server/gateway-external.ts` 与「模型与协议」页配置卡片——生成网关访问密钥（Bearer），对外暴露兼容 OpenAI 的 `GET /v1/models`、`POST /v1/chat/completions`（含 SSE 流式）以及兼容 Anthropic 的 `POST /v1/messages`、`/v1/responses`，附跨域 CORS 预检，配置好后可在局域网或公网任意机器、任意客户端工具（Cursor、Codex、Cherry Studio、Claude Code 等）直接填写地址与密钥使用。
- **Android 内置本地运行时**：APK 体积从约 72KB 升级到约 64MB，内置 Termux Node.js 运行时（arm64-v8a 与 armeabi-v7a，16KB 页对齐）与纯 JS 服务端载荷（`node:sqlite` + `scrypt` 回退，零 `.node` 原生扩展依赖）；以 `libnexusnode.so` 形式打包进 `jniLibs` 并启用 `extractNativeLibs`，由前台服务 `LocalRuntimeService`（`dataSync` 类型）启动并通过 WakeLock/WifiLock 保活。启动页支持「本地运行」（自定义端口、可选开放局域网 0.0.0.0、自动等待 `/healthz` 就绪后进入 WebView）与「连接远端」（填地址 + 用户名密码登录）双模式切换；菜单支持重启/停止本地服务、查看运行日志。
- **安卓权限适配**：声明并按需申请 `POST_NOTIFICATIONS`（Android 13+ 动态申请）、`WAKE_LOCK`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`（界面提供一键申请后台保活白名单入口）、`ACCESS_NETWORK_STATE`、`ACCESS_WIFI_STATE`，保持 `usesCleartextTraffic` 支持局域网 HTTP；前台服务通知带「停止服务」操作按钮。
- **自定义图片吉祥物**：`POST /api/ui/mascots/custom-image`（1MB 内，PNG/JPG/WebP/GIF 魔数校验）与 `DELETE /api/ui/mascots/:id`，外观中心支持上传自己的图片作为吉祥物并立即全局启用或删除。
- **GitHub Pages 介绍页**：更新 `site/index.html` 至 v0.3.0（含 GHCR 镜像一键拉取命令、服务端/客户端说明、Octopus 云主机与额度池截图），新增 `.github/workflows/pages.yml` 自动部署到 `https://tyz2028.github.io/nexuscontrol/`。

### 变更与改进

- **默认绑定与亮白外观**：默认监听地址从 `127.0.0.1` 改为 `0.0.0.0`；默认主题改为清亮白 `light`（背景 `#F5F8FC`、主色 `#2679D8`），左侧栏新增收起/展开按钮并持久化状态。
- **纯 JS 运行时回退**：新增 `src/server/sqlite.ts`（优先 better-sqlite3，失败回退 Node 内置 `node:sqlite`），`crypto.ts` 密钥派生在缺少原生 `@node-rs/argon2` 时回退 `crypto.scryptSync`；`bin/nexuscontrol.mjs` 在预编译二进制补装失败时自动回退内置 SQLite 引擎而非退出报错，保证 npm 安装与启动零报错。
- 测试扩充至 88 项单元/集成测试与 15 项 Playwright E2E（新增 v0.3.0 默认绑定与凭据、Octopus 签名闭环、跨机客户端代理、外部双协议网关、自定义吉祥物与改密闭环用例）。

## [0.2.3] - 2027-01-01

### 新增与变更

- **品牌头像与封面**：采用新像素头像作为软件图标、封面与头像标识——替换 Web favicon、PWA 图标（含 maskable）、侧边栏品牌 Logo、顶栏用户头像、登录/分享封面图，以及 Windows `.ico`、Linux 桌面图标（deb/rpm 内）、Android `ic_launcher`、iOS AppIcon、鸿蒙 `app_icon`。
- **封面横幅**：新增 `docs/assets/cover.png`（README 顶部与介绍页 og:image）及像素原图 `docs/assets/avatar.png`（可直接用作头像上传）。
- **图标生成脚本**：`scripts/make-brand.py` 基于 12×12 像素矩阵无损缩放生成全部尺寸图标，无插值模糊。
- **全仓禁用 emoji**：清理 README 状态表、控制台文案、doctor 输出（改为 `[OK]`/`[WARN]`/`[FAIL]`）与产品介绍页中的 emoji/装饰符号；在 `CONTRIBUTING.md` 中约定后续提交禁用 emoji。

## [0.2.2] - 2027-01-01

### 新增

- **外观主题**：新增「Fluent 云母」（微软 Fluent 风格、小圆角）与「Mochi 软糖」「Mochi 夜晚」（mochi-compose 风格、超大圆角、柔和阴影）三套内置主题，外观中心一键切换；灵感来自 [FluentPy](https://github.com/XDDXMT/FluentPy) 与 [mochi-compose](https://github.com/feice11/mochi-compose)。
- **产品介绍页**：新增 `site/index.html` 单文件静态介绍页（参照 WorkBuddy 分区叙事：Hero / 核心能力 / 界面展示 / 全平台安装 / 安全 / 开源 CTA），可直接用浏览器打开或部署到 GitHub Pages。

## [0.2.1] - 2027-01-01

### 修复

- **Android APK 构建**：不再使用 `android-actions/setup-android`（其 `sdkmanager "tools"` 在最新 runner 上已不可用），改为直接使用 runner 预装 Android SDK 并在缺失时按需安装 `platforms;android-34` 与 `build-tools;34.0.0`；APK 现已随 Release 发布（`versionName=0.2.1`、`versionCode=201`）。
- **iOS 未签名 IPA 构建**：部署目标从 iOS 14 提升到 iOS 16，匹配 SwiftUI API（`ultraThinMaterial`、`borderedProminent` 等）；IPA 现已随 Release 发布。
- **npm 发布确认**：发布步骤改为轮询 registry 等待版本可获取（新版本入库有 1–3 分钟传播延迟），避免误报窗口。
- **npm 12 安装体验**：`bin/nexuscontrol.mjs` 首次启动自动补装 better-sqlite3 预编译二进制并给出明确修复指引；`install.sh` / `install.ps1` 自动为 npm 12+ 追加 `--allow-scripts`。

## [0.2.0] - 2027-01-01

### 新增

- **插件运行时与 Skills**：独立子进程 + Node 权限模型 + vm 沙箱；清单校验、Ed25519 签名验证、`plugin-dev` 本地开发目录；权限审批流（`net:fetch` 等）与撤销；`/api/plugins`、`/api/skills` 接口与前端「插件与技能」页。
- **插件市场**：官方签名索引仓库 [tyz2028/nexus-plugins](https://github.com/tyz2028/nexus-plugins)，支持索引验签、包 SHA-256 校验、一键安装与升级提示；插件签名/索引构建脚本（`scripts/plugin-sign.mjs`、`scripts/build-registry.mjs`）。
- **cloudflared 免登录隧道**：内置自动下载官方 cloudflared（支持 Linux/macOS/Windows）、解析 `trycloudflare.com` 公网地址、启停与状态事件；`nexuscontrol --tunnel` 自动绑定 `0.0.0.0` 并开启隧道；前端「基础设施」页一键开关。
- **SSH 主机管理**：加密凭证存储、连通性测试、命令执行、本地端口转发与停止；凭证不回显。
- **多节点**：节点注册、健康检查与状态记录。
- **外部连接器**：GitHub / GitLab / 通用 HTTP / Webhook，配置加密、读写作用域、同源与 SSRF 防护、调用审计。
- **告警与预算**：预算规则（全局/Agent/供应商，日/月周期，阈值幂等）、花费汇总、自动告警联动站内/Webhook/Telegram/飞书通知。
- **数据生命周期**：保留策略（审计、通知、调用/终端日志、备份份数/天数）手动与定时清理；多目标备份（本地目录 / WebDAV / S3 兼容对象存储 SigV4），备份创建后自动分发。
- **Web 终端与诊断**：`/ws/terminal` WebSocket 终端（会话鉴权 + 同源校验，管道降级模式）与终端日志留存；`/api/diagnostics` 与 `nexuscontrol doctor` 体检（SQLite、WAL、磁盘、内存、隧道、死信等）。
- **前端与移动端**：新增插件、基础设施、运维三个页面；PWA 清单、Service Worker、图标与安装元信息；底部 Tab 横向滚动适配 10 个入口。
- **全平台安装包**：npm 包（`npm install -g nexuscontrol`）、deb、rpm、Linux 预构建 tar.gz、macOS 通用包、Windows 便携 zip 与 NSIS 安装程序、Android APK、iOS 未签名 IPA（CI macOS 构建）、HarmonyOS ArkTS 工程源码、通用 `install.sh` / `install.ps1` 脚本、Docker 镜像。
- **仓库规范**：Issue 模板（错误报告/功能建议）、PR 模板、CONTRIBUTING、SECURITY、CHANGELOG、Dependabot、插件开发者文档、全平台安装文档。

### 改进

- 限流支持通过 `NEXUS_RATE_PUBLIC_PER_MIN`、`NEXUS_RATE_AUTH_PER_MIN`、`NEXUS_RATE_API_PER_MIN` 调整。
- 诊断与 `doctor` 正确读取 `meta.schema_version`。
- 插件子进程透传 TLS 证书与代理环境变量，兼容企业代理与自定义 CA。

### 修复

- 修复首次发布工作流在上游版本已更新时的版本提交冲突（rebase 重试）。
- 修复前端行内表单输入框宽度导致按钮换行的问题。

## [0.1.2] - 2027-01-01

- 初始公开版本：Web 控制台、任务状态机、模型网关、密钥管理、备份、Docker 与 CI 自动发布。
