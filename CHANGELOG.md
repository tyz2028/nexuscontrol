# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，每个版本由 GitHub Actions 自动发布到 npm、GitHub Releases 与 GHCR。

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
