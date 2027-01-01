# 智能体接管（Agent Takeover）与常驻 BOT 协作指南

NexusControl v0.4.0 提供两条互补的接管路径：

1. **会话隔离接管（默认，零副作用）**：不修改 `~/.claude`、`~/.codex`、`~/.zcode` 等原生配置，而是在数据目录 `agent-homes/<agent>/<hash>/` 下生成独立配置文件，通过环境变量把由 NexusControl 拉起的进程指向 NexusControl 外部模型网关。
2. **原生配置接管（写入真实配置文件）**：直接把模型网关地址与令牌写入客户端原生配置，让**你在外部终端手动运行的** Codex / Claude Code 等也走 NexusControl。写入前自动逐文件做原始字节快照（Base64 备份 + SHA-256），支持一键单个恢复、一键全部恢复，以及 CLI 离线恢复（忘记关 Nexus 导致配置被占用时也能恢复）。

## 一、支持的智能体目录

侧栏「智能体接管」页实时扫描本机 PATH 与 `--version`，内置 19 个智能体规格：

| 智能体 ID | 名称 | 隔离配置机制 | 原生接管 | 会话拉起方式 |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `CLAUDE_CONFIG_DIR` + `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` | `~/.claude/settings.json` 的 `env.*` | CLI 无头 / ACP（`claude-agent-acp`） |
| `codex` | Codex | `CODEX_HOME`（`config.toml` + `catalog.json`，强制 `wire_api="responses"`） | `~/.codex/config.toml` + `experimental_bearer_token` | CLI 无头 / ACP（`codex-acp`） |
| `zcode` | ZCode | `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` + `ZCODE_DATA_BASE_DIR`（官方 `provider_config.json` schema） | 原生配置 | CLI / ACP |
| `codebuddy` | CodeBuddy | `CODEBUDDY_CONFIG_DIR`（`models.json` 按 id 匹配 + `settings.json`） | `~/.codebuddy/models.json` | 原生 `codebuddy --acp` |
| `deepseek-harness` | DeepSeek Harness | `DSH_HOME`（`cordis.patch.yml` + `profiles/acp/cordis.patch.yml` + `.env`） | DSH 配置目录 | 原生 `dsh --profile acp` / headless |
| `opencode` | OpenCode | `XDG_CONFIG_HOME/opencode/opencode.json` | `opencode.json` | CLI 无头 |
| 其余 13 个 | Qwen / Kimi / Gemini CLI / Aider / Goose / OpenHands / Crush / Pi / AutoHand / Dirac / Hermes / Sigit / Letta | 统一 `OPENAI_BASE_URL` / `OPENAI_API_KEY` 环境变量注入 | 视目录支持情况 | CLI 无头 |

> **为什么模型网关必须保留工具调用？** 编码 Agent 依赖 `tool_calls`（OpenAI）、`tool_use`（Anthropic）与 `function_call`（Responses）进行文件读写与命令执行。NexusControl 外部网关内置 `ToolAwareBridge`：OpenAI `/chat/completions` 与 Anthropic `/v1/messages` 原生透传工具块与 SSE；跨协议调用（例如 Anthropic 上游接 OpenAI 客户端，或反之）时自动转换 tools、tool_calls、tool_result 结构；Codex 的 `/v1/responses` 在上游不支持 Responses 时自动桥接到 Chat Completions 并把工具调用还原为 Responses 事件流（`response.function_call_arguments.delta` 等）。

### 原生接管的离线恢复

如果写入了原生配置后服务异常，可在终端直接执行（无需登录、无需密码）：

```bash
nexuscontrol restore-providers
```

该命令直接离线读取数据目录 SQLite 中的快照表 `agent_takeovers` 恢复所有仍处于 active 状态的文件。单个文件只有在未被外部再次修改（SHA-256 未变化）时才会在「原先不存在」的情况下被删除，绝不误删你事后手动新增的配置。

## 二、后台拉起与 ACP 协议

「智能体接管」页支持三种拉起方式：

- **CLI 无头模式**：使用目录中预定义的参数模板（`{prompt}` 占位符；无占位符时通过标准输入 stdin 传入提示词），也可自定义可执行文件与参数。子进程后台异步运行，实时输出保存到内存（上限 1MB）并落盘到 `<dataDir>/agent-runs/<runId>.log`，前端可轮询查看与停止进程组。
- **ACP v1 模式**：通过 stdio 换行分隔 JSON-RPC 完成 `initialize`（`protocolVersion: 1`）→ `session/new` → `session/prompt`。宿主自动处理服务端反向请求：`session/request_permission` 在只读模式下拒绝、其余模式自动选择允许项；`fs/read_text_file` / `fs/write_text_file` 强制限制在当前 `cwd` 目录内，越界路径直接拒绝。
- **一键安装 CLI**：页面上的「一键安装 CLI」按钮只执行目录内置的固定安装命令（非任意用户命令拼接），后台运行并记录安装日志供页面刷新查看。

## 三、常驻 BOT：接管其他智能体的智能体

BOT 不是普通聊天窗口，而是拥有独立人格目录、长期记忆、技能挂载、目录白名单、定时调度与团队委派权限的常驻智能体。

### 1. 目录与人格文件

每个 BOT 在 `<dataDir>/bots/<slug>/` 下拥有独立目录：

- `SOUL.md`：角色人格与职责定义（创建时写入，之后支持外部直接编辑，每次运行优先从磁盘读取）。
- `MEMORY.md`：持久记忆。每次任务完成后自动追加一条时间与摘要记录，下一轮对话注入最近摘录。

### 2. 执行后端选择

- **接管编码 Agent**：`agentId` 选择 `codex`、`claude`、`codebuddy` 等时，BOT 把 `SOUL + 团队信息 + 技能正文 + 记忆摘录 + 本次任务` 组装成完整提示词，交给 `AgentRunnerService`（CLI 或 ACP）在 `workingDir` 中执行，返回真实终端输出。
- **内置模型网关**：`agentId` 选 `builtin` 时直接走 NexusControl 内部模型网关，适合做协调者、审查者、日报汇总或纯对话成员，不需要本机安装任何 CLI。
- **目录白名单（强制安全边界）**：`authorizedRoots` 为允许操作的目录列表（`workingDir` 和每次消息附带的 `cwd` 都必须落在白名单 realpath 内，防止 `../` 越权）。白名单为空时默认只允许访问 BOT 自身目录。自定义 `execConfig` 可指定特殊安装路径的命令与参数（`{prompt}` 占位）。

### 3. 技能挂载与 `/handoff` 自主接力

创建或编辑 BOT 时可勾选技能库中的技能（最多 12 个、总注入长度不超过 30KB），其 `SKILL.md` 正文会自动注入系统提示词。

当 BOT 回复中单独一行出现 `/handoff @成员slug 具体任务` 时触发接力：

- **模型自主接力默认拒绝**：只有在「委派授权」中创建了源 BOT → 目标 BOT 的有效 Grant（`read_only` / `workspace` / `custom` 范围，可设过期时间）才会真正执行；未授权时拦截执行、在回复中附加拦截说明，并写入委派审计记录（状态 `denied`）。
- **用户显式 `/handoff`**：在对话框第一行直接输入 `/handoff @成员 任务` 属于用户本人明确指令，可直接发起接力（仍受最大嵌套深度 4 层保护）。
- **跨机器 HTTP 委派**：委派目标填写 `https://另一台Nexus地址` 或 `remote:https://...` 时，通过 `POST <目标>/api/bots/delegate/inbound` 发起远端委派（Bearer Token 存于 `bot_delegation_token`，远端入站要求 `NEXUS_BOT_DELEGATION_TOKEN` 或数据目录配置 `bot_delegation_inbound_token` 匹配，强制 `read_only` 或受限 `workspace` 范围）。

### 4. 多 BOT 群组

「BOT 协作 → 群组」支持多成员群聊与四种协作模式：

| 模式 | 行为 |
| --- | --- |
| `parallel` | 所有被 `@` 提及的成员并行执行，回复汇总到群时间线 |
| `sequential` | 按成员顺序串行执行，前一位的产出作为上下文传给下一位 |
| `coordinator` | 先由协调者拆解，再分派成员执行并汇总复核 |
| `independent` | 同一任务独立并行给出多份方案，便于对比择优 |

群消息支持 `@成员名`、`@slug` 与 `@everyone` 提及解析；不指定 `@` 时默认广播给群内全部成员。群消息时间线保存在以 `gchat_<groupId>` 标识的会话中。

### 5. 定时调度与外部渠道

- **定时计划**：`schedules` 支持每 N 分钟（`intervalMinutes`）或每日固定时间（`time: "HH:MM"`）。服务端每 30 秒检查一次（`unref` 定时器，不阻止进程退出），同一 BOT 正在执行时自动跳过防重入。页面也可点击「立即跑一次」手动触发。
- **Webhook 渠道**：每个 BOT 自动生成 Webhook 地址 `POST /webhook/bots/:botId`（支持在页面重置 Token），外部系统（CI、GitHub Actions、告警平台）携带 Token 发送 `{ "text": "任务内容" }` 即可同步获得 BOT 回复 JSON。
- **Telegram 渠道**：填入 Bot Token 与允许的 Chat ID 白名单后，服务通过 `getUpdates` 长轮询接收消息、调用 BOT 并用 `sendMessage` 回复，实现手机 Telegram 直接指挥编码 Agent 团队。
