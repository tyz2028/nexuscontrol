# 部署到 Vercel 与 Cloudflare Workers / Containers

很多用户希望把 NexusControl 部署到 Vercel 或 Cloudflare 边缘网络。这里先讲清楚底层能力边界，再给出**已随仓库交付的可部署方案**（代码 + 配置 + GitHub Actions 工作流 + 一键部署按钮），不夸大 Serverless 的能力。

## 一、为什么完整服务端不能原封不动塞进 Vercel Function 或纯 Workers Isolate？

NexusControl 的完整服务端依赖：

- `better-sqlite3` / `node:sqlite` 读写持久化本地 SQLite 文件；
- `child_process` 拉起编码 Agent CLI 子进程与 ACP stdio 会话，以及守护进程 PID 管理；
- 本地文件系统上的 BOT `SOUL.md`/`MEMORY.md`、技能目录、插件目录与长期运行定时器。

而托管平台的事实限制是：

| 平台 | 文件系统 | 子进程 / PTY | 本地 SQLite | 内存与时长 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **Vercel Functions** | 仅 `/tmp` 临时目录，实例回收即丢 | 可短暂 fork 但请求结束即回收，不支持常驻守护与 WebSocket PTY 服务 | 不能可靠持久保存本地文件库 | 单请求执行时长限制（Fluid compute 可配）、包体限制 | 适合部署**无状态反向代理入口**，把流量转发到常驻源站 |
| **Cloudflare Workers（纯 Isolate）** | 无持久本地文件系统 | `node:child_process` 为不可运行的 stub | `node:sqlite` 不可运行；官方持久化方案是 **D1** | Isolate 128MB 内存、CPU 时间配额 | 适合用 **D1 + Web Crypto** 重写边缘版轻量控制面与模型网关 |
| **Cloudflare Containers** | 容器文件系统 + 持久卷挂载 | 完整 Linux 容器，可跑 Docker 镜像 | 支持 | 按容器规格分配 | 可以在 Cloudflare 上跑**完整版 NexusControl Docker 服务端** |

因此本仓库提供**三种对应方案**，按需求选择：

---

## 二、Vercel 一键部署（Serverless 反向代理 + 常驻源站模式）

### 架构说明

仓库根目录已包含 `vercel.json` 与 `api/index.ts`。Vercel 上的函数会把请求（页面、静态资源、`/api/*`、模型网关 `/v1/*`、SSE 流式响应、Webhooks）流式转发到你配置的常驻 NexusControl 源站环境变量 `NEXUS_SERVER_URL`。

- **优点**：Vercel 全球 CDN 边缘加速、自动 HTTPS、一个固定域名访问多个源站（也可先在 Vercel 域名上配 Cloudflare Access 做前置防护）。
- **限制**：所有数据、密钥、编码 Agent 子进程实际运行在源站机器上；源站必须是一个公网或可通过 Cloudflare Tunnel 访问到的 HTTPS 地址；WebSocket 长连接在 Vercel 代理链路中不保证常驻（控制台实时日志主要使用 SSE，可正常工作）。

### 部署步骤

1. **先启动一台常驻源站**（VPS、NAS、家里的电脑或 Cloudflare Containers）：

   ```bash
   docker run -d --name nexuscontrol --restart unless-stopped \
     -p 8080:8080 -v nexus-data:/data \
     ghcr.io/tyz2028/nexuscontrol:latest
   # 通过 Caddy / Nginx / Cloudflare Tunnel 把 https://nexus-origin.example.com 指向本机 8080
   ```

2. **一键导入 Vercel**（仓库公开后点击即可）：

   <https://vercel.com/new/import?s=https://github.com/tyz2028/nexuscontrol>

   或在 Vercel 控制台「Add New → Project」导入 `tyz2028/nexuscontrol` 仓库，无需修改构建命令（`vercel.json` 已配置好路由）。

3. **配置环境变量**：在 Vercel 项目 `Settings → Environment Variables` 添加：

   | 变量名 | 示例值 | 说明 |
   | --- | --- | --- |
   | `NEXUS_SERVER_URL` | `https://nexus-origin.example.com` | 你的常驻 NexusControl 源站 HTTPS 地址（末尾不加斜杠） |

4. 点击 Redeploy 重新部署。之后访问 Vercel 分配的域名，看到的就是完整的 NexusControl 控制台，使用源站的用户名密码（默认 `root` / `123456`，请尽快修改）登录即可。

> **未配置 `NEXUS_SERVER_URL` 时的行为**：访问页面会显示一个带操作指引的 503 配置页；API 请求返回 JSON 错误码 `NEXUS_SERVER_URL_MISSING`，不会报无意义的 500 崩溃。

---

## 三、Cloudflare Workers 边缘版（Workers + D1 + Web Crypto）

如果你不需要本机终端子进程，只想要一个**跑在 Cloudflare 边缘的轻量控制台 + 加密模型密钥库 + OpenAI 兼容网关 + Octopus 代理**，仓库的 `deploy/cloudflare/` 目录就是为此专门编写的边缘版（不 import 任何 `node:sqlite` 或 `child_process`）。

### 边缘版功能清单

- **管理员认证**：首次访问通过 `/api/auth/setup` 初始化管理员（或自定义密码）；密码用 **Web Crypto PBKDF2-SHA256（10 万次迭代 + 随机盐）** 哈希存入 D1，登录后签发随机 Session Token（D1 存哈希），Cookie 设置 `HttpOnly; Secure; SameSite=Lax`。写接口校验同源 Origin 防 CSRF。
- **模型供应商管理**：在网页控制台或 `/api/providers` 添加 OpenAI / Anthropic 兼容供应商；API Key 使用 **AES-GCM** 加密（密钥由 Cloudflare Secret `NEXUS_MASTER_KEY` 通过 SHA-256 派生）后存入 D1，页面只回显掩码。
- **边缘模型网关**：对外暴露：
  - `GET /v1/models`（聚合已配置模型）
  - `POST /v1/chat/completions`（OpenAI 兼容，原生透传 `tools` 与 `stream` SSE 流）
  - `POST /v1/messages`（Anthropic Messages 透传）
  调用方使用 `NEXUS_GATEWAY_API_KEY`（或 Bearer 密钥）鉴权。供应商 Key 在 Worker 内存中解密后立即发往上游，上游响应流式透传给客户端。
- **Octopus 代理**：`/api/octopus/*` 代理到 `https://octoterm.si/*`，方便在边缘侧访问 Octopus 服务。
- **内置轻量控制台页面**：Worker 根路径 `/` 直接返回内置单页 HTML（登录、供应商添加与列表、网关密钥提示、额度与 Octopus 入口），无需额外静态托管。

### 方式 A：GitHub Actions 一键自动部署（推荐，不用本地装 Wrangler）

1. 把本仓库 Fork 或推送到你自己的 GitHub 仓库。
2. 在 Cloudflare 控制台获取：
   - `Account ID`（Workers & Pages 概览页右侧）；
   - API Token：到 `My Profile → API Tokens → Create Token`，权限至少包含 **Account → Workers Scripts → Edit**、**Account → D1 → Edit**、**User → User Details → Read**。
3. 进入 GitHub 仓库 `Settings → Secrets and variables → Actions`，添加以下仓库 Secrets：
   - `CLOUDFLARE_API_TOKEN`（必填）
   - `CLOUDFLARE_ACCOUNT_ID`（必填）
   - `NEXUS_MASTER_KEY`（建议填，随机 32 位以上字符串，用于加密供应商 Key）
   - `NEXUS_GATEWAY_API_KEY`（选填，也可部署后在 Workers 设置中配置）
4. 打开仓库 **Actions → Deploy Cloudflare Workers (D1 Edge Edition)** → **Run workflow** 手动运行。
5. 工作流（`.github/workflows/deploy-cloudflare.yml` 调用 `deploy/cloudflare/scripts/deploy.sh`）会自动：创建 D1 数据库 `nexuscontrol-edge-db` → 把真实 `database_id` 写入 `wrangler.toml` → 执行远程 D1 迁移 `0001_init.sql` → 部署 Worker → 写入 Secrets。运行完成后在日志里即可拿到 `https://nexuscontrol-edge.<你的子域>.workers.dev` 地址。

### 方式 B：本地 Wrangler 命令行部署

```bash
# 安装 wrangler 并登录你的 Cloudflare 账号
npx wrangler@3 login
npx wrangler@3 d1 create nexuscontrol-edge-db
# 把输出的 database_id 填入 deploy/cloudflare/wrangler.toml

cd deploy/cloudflare
npx wrangler@3 d1 migrations apply nexuscontrol-edge-db --remote
npx wrangler@3 secret put NEXUS_MASTER_KEY
npx wrangler@3 secret put NEXUS_GATEWAY_API_KEY
npx wrangler@3 deploy
```

本地开发调试（自动建本地 D1）：

```bash
cd deploy/cloudflare
npx wrangler@3 d1 migrations apply nexuscontrol-edge-db --local
npx wrangler@3 dev
```

---

## 四、Cloudflare Containers 部署完整版服务端（含子进程与完整控制台）

如果既要 Cloudflare 的网络与托管，又要**完整版** NexusControl（BOT 接管编码 CLI、插件沙箱、SQLite 持久化、原生接管恢复等），请使用 Cloudflare Containers 而不是纯 Worker Isolate：

1. 完整版镜像已经发布在公共镜像仓库（可直接匿名拉取）：

   ```bash
   docker pull ghcr.io/tyz2028/nexuscontrol:latest
   # 或锁定版本：ghcr.io/tyz2028/nexuscontrol:v0.4.0
   docker run -d --name nexuscontrol -p 8080:8080 -v nexus-data:/data ghcr.io/tyz2028/nexuscontrol:latest
   ```

2. 若用 Cloudflare Containers（`containers` 配置段，需要 Wrangler 4.x 与支持 Containers 的账号计划）：
   - 将 `ghcr.io/tyz2028/nexuscontrol:v0.4.0` 推到你的 Cloudflare Registry 或在 `containers.image` 中引用可拉取的镜像地址；
   - 给容器挂载持久卷（例如 `/data` 挂载 R2/Volume 或通过 Durable Object 持久化目录约定）并注入环境变量 `NEXUS_DATA_DIR=/data`、`NEXUS_ADMIN_PASSWORD=<强密码>`；
   - 注意：纯 Worker 前置路由无法直接替代 `child_process`，完整容器启动后在 Cloudflare 控制台查看容器分配的公网入口，再按需把 Vercel 的 `NEXUS_SERVER_URL` 指向该容器入口，即可实现「Vercel 加速域名 + Cloudflare 容器后端」的组合。

## 五、三种方案怎么选？

| 需求场景 | 推荐方案 |
| --- | --- |
| 想要一个公网域名访问家里/公司已有的 NexusControl | **Vercel 反向代理模式**（配 `NEXUS_SERVER_URL`） |
| 只想要轻量模型 Key 托管、团队共享一个 OpenAI 兼容网关、代理 Octopus，不想维护服务器 | **Cloudflare Workers + D1 边缘版** |
| 要在云端跑 BOT 接管编码 CLI、定时任务、完整插件沙箱与本地 Git 工作台 | **常驻 VPS / NAS Docker 或 Cloudflare Containers 完整服务端**（也可在前面再挂 Vercel 代理域名） |
