# GitHub 连接与 Git 工作台指南

「GitHub」页（侧栏 `GitHub` 入口）把账号授权、仓库管理、Issues、Pull Requests、GitHub Actions、Releases、Webhook 自动触发 BOT 以及本地 Git / Worktree 工作台整合到一个界面中。

## 一、连接 GitHub 账号（两种方式）

### 1. Personal Access Token（PAT，推荐个人/自托管使用）

1. 在 GitHub 打开 `Settings → Developer settings → Personal access tokens`：
   - 经典 Token（classic）建议勾选 `repo`、`workflow`、`read:org`（操作私有仓库与 Actions 所需）；
   - 细粒度 Token（fine-grained）授予目标仓库的 Contents、Issues、Pull requests、Actions、Metadata 读写权限。
2. 在「GitHub」页粘贴 Token（密码框遮蔽输入）并点击连接。
3. NexusControl 先调用 `GET /user` 验证 Token 有效性，然后把 Token **用密钥库 DEK 加密后存入 `credentials` 表**（`kind = 'github_token'`）。`gh_accounts` 表只存登录名、头像、scope、API 地址等非敏感元数据，**数据库任何地方都不落明文 Token**。
4. 使用 GitHub Enterprise 或自建 GHE 时，填写自定义 API 根地址（如 `https://github.example.com/api/v3`）。断开连接会删除对应加密凭证。

### 2. OAuth 设备码登录（Device Flow，无需回调域名）

1. 在 GitHub 创建一个 OAuth App，拿到 `Client ID`（也可通过服务端环境变量 `NEXUS_GITHUB_CLIENT_ID` 预置）。OAuth App 需允许 Device Flow（或在组织设置允许）。
2. 切换到「OAuth 设备码登录」标签，输入 Client ID 点击生成设备码。
3. 页面展示 8 位用户码（如 `ABCD-1234`）与授权链接 `https://github.com/login/device`，打开链接输入用户码并确认。
4. 回到页面点击「我已完成授权，立即检查」，服务端轮询换取 Access Token 后自动走与 PAT 相同的加密入库流程。默认请求 scope 为 `repo read:org workflow`。

连接成功后页面展示当前账号、Token scopes 与 API 速率限制信息。

## 二、仓库、Issues、PR、Actions 与 Releases

- **仓库列表**：支持分页与关键词搜索，显示私有/公开标签、默认分支、星标数、开放 Issue 数与描述；支持一键创建新仓库（可选私有）。点击「克隆到工作区」直接把仓库克隆到本地授权工作区。
- **Issues**：切换目标仓库（`owner/repo`）后查看开放/关闭列表、新建 Issue（标题 + 正文 + 标签）、发表评论、关闭 Issue。
- **Pull Requests**：查看 PR 列表、创建 PR（`title`、`head` 源分支、`base` 目标分支、`body`），支持一键 `squash` / `merge` / `rebase` 合并。
- **Actions 与 Releases**：查看工作流运行记录（状态、结论、触发分支），一键重新运行失败的 workflow（rerun）；查看发布列表并按 tag 创建新 Release。

所有 GitHub REST API 请求统一带 `Authorization: Bearer <token>`、`X-GitHub-Api-Version: 2022-11-28`、`User-Agent: nexuscontrol` 与超时控制；上游返回 4xx/5xx 时向前端返回清晰的错误码与 GitHub 原始 message。

## 三、本地 Git / Worktree 工作台（Token 绝不写进 `.git/config`）

默认工作区根目录为 `<dataDir>/workspaces`，可通过环境变量 `NEXUS_WORKSPACE_ROOTS`（多个目录用系统路径分隔符 `:` 分隔）追加允许的工作区根。所有本地路径参数均做 realpath 包含校验（支持尚待创建的新克隆目录），越界访问返回 `403 PATH_NOT_AUTHORIZED`。

- **克隆仓库（安全鉴权）**：
  - 远程仓库要求 `https://` 地址（拒绝把 Token 拼进 URL 的写法）；
  - Token 通过子进程环境变量 `GIT_CONFIG_COUNT=1` + `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader` + `GIT_CONFIG_VALUE_0=Authorization: Bearer <token>` 注入，**绝不出现在 `argv` 参数列表，也绝不写入 `.git/config` 的 remote URL**；
  - 返回输出中的 Token 子串会被二次清洗替换为 `***`。
- **状态与分支**：`git status --porcelain` 变更列表、当前分支、本地分支列表、最近 10 条提交记录；支持新建/切换分支。
- **提交**：填写提交信息一键执行 `git add -A` + `git commit`（可指定作者名与邮箱）。
- **Worktree 并行开发**：支持 `git worktree add`（从指定分支拉出独立目录让多个 BOT 并行改不同分支互不干扰）与 `worktree remove`、查看 worktree 列表。
- **文件浏览与在线编辑**：列出目录内容、读取文本文件、保存修改（限制在工作区根内，防路径穿越）。

## 四、GitHub Webhook 自动触发 BOT

1. 在「GitHub」页底部「Webhook 与自动触发」区域查看自动生成的 Webhook Secret（HMAC-SHA256 密钥）并选择绑定的 BOT（留空则只记录事件不触发任务）。
2. 在 GitHub 仓库的 `Settings → Webhooks → Add webhook` 中：
   - Payload URL 填 `https://你的Nexus域名/webhook/github`；
   - Content type 选 `application/json`；
   - Secret 粘贴页面上显示的 Webhook Secret；
   - 勾选 `Issues`、`Pull requests`、`Push`、`Workflow runs` 等事件。
3. NexusControl 对原始请求字节（`rawBody`）用 `X-Hub-Signature-256` 做 HMAC-SHA256 常量时间比对，签名错误返回 401 并拒绝处理。
4. 验证通过后记录投递事件（事件类型、action、仓库、触发者、标题摘要、时间），并在命中关键事件（新 Issue、PR 新建/更新、Push、Workflow 失败、Release 发布）时自动组装上下文提示词触发绑定的 BOT 处理。例如让代码审查 BOT 自动审查新 PR 或在 CI 失败时自动拉起修复 BOT。

## 五、HTTP API 速查（便于脚本调用）

所有 `/api/github/*` 接口需要登录会话 Cookie 或 `Authorization: Bearer <登录Token>`（写操作需 `x-nexus-csrf: 1` 头）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/github/status` | 当前连接账号与 scopes |
| POST | `/api/github/connect/pat` | PAT 连接（`token`、`apiUrl?`） |
| POST | `/api/github/disconnect` | 断开并清除凭证 |
| POST | `/api/github/device/start` `/poll` | OAuth 设备码流程 |
| GET | `/api/github/repos` / POST | 列出 / 创建仓库 |
| GET/POST | `/api/github/repos/:owner/:repo/issues` | Issues 查询与创建 |
| POST | `/api/github/repos/:owner/:repo/issues/:number/comment` | 评论 Issue |
| GET/POST | `/api/github/repos/:owner/:repo/pulls` | PR 查询与创建 |
| POST | `/api/github/repos/:owner/:repo/pulls/:number/merge` | 合并 PR |
| GET | `/api/github/repos/:owner/:repo/actions` | Workflow 运行记录 |
| POST | `/api/github/git/clone` | 安全克隆（`url`、`targetDir?`、`branch?`） |
| POST | `/api/github/git/status` `/branches` `/commit` `/worktrees` | 本地 Git 操作 |
| GET/PUT | `/api/github/git/file` | 工作区文件读写 |
| GET/PUT | `/api/github/webhook` | Webhook Secret 与绑定 BOT 查询/设置 |
