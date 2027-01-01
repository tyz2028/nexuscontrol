# 架构说明（阶段 1a / 1b 交付）

## 1. 进程边界

控制台设计目标：**控制台进程内 ~200MiB**（硬上限 256MiB，压测见 `docs/loadtest-report.md`）。

| 组件 | 位置 | 内存预算 | 说明 |
| --- | --- | --- | --- |
| HTTP 控制台（路由/鉴权/SSE/静态资源） | 控制台进程内 | 计入 200MiB | 单进程 Node，SQLite WAL + 单写者队列 |
| 任务/状态机/Notifier 调度 | 控制台进程内 | 计入 | 纯内存事件总线 + 落库 |
| 监控采集 Agent（Beszel Agent 等） | **外置**（`compose.infra.yml` 的 `monitor`） | 64MiB 容器上限 | 控制台不重造采集栈，只做展示与告警联动 |
| 本地模型网关（上游 LLM 请求） | **外置** | — | 控制台仅存路由与协议转换，不本地推理 |
| 插件 / Agent 沙箱子进程 | **外置** | 独立记账 | 阶段 7 起按 ADR-002：子进程 + 消息传递，未声明权限 → 403 |
| 浏览器接管进程（CDP） | **外置** | 独立记账 | 阶段 3 目标：挂载已登录 Chrome，复用登录态 |
| PTY 子进程（终端程序） | **外置** | 独立记账 | 阶段 11 目标：WebSocket PTY，会话/日志/权限由控制台接管 |
| ingress（限流/签名校验） | 控制台进程内（逻辑层） | 计入 | 所有外部请求先过统一 ingress（ADR-005） |
| 反向代理 / Cloudflare Tunnel | 外置 | — | TLS 终止位置与信任边界见 `docs/deployment.md` |

当前实现（阶段 1–13）中，除「监控 Agent」模板外，其余外置组件尚未落地（见 README 完成度表）。

## 2. 核心 ER 草图

```
users(id, username, kdf_salt, wrapped_dek, recovery_wrapped_dek, key_version, ...)
  └─< auth_sessions(id, user_id, token_hash, label, expires_at, revoked_at)
  └─< device_auth(id, user_code, device_code_hash, client_name, status, user_id, access_token_hash, expires_at)

credentials(id, name, kind, provider, ciphertext, key_version)   -- AES-256-GCM，DEK 加密
providers(id, name, label, protocol, base_url, api_key_credential_id, models, enabled)
model_routes(id, match_kind[task|role|default], match_value, provider_id, model, priority)
prompt_layers(id, scope[model|account|session], scope_id, content)           -- 三层继承

tasks(id, title, instruction, status, role, idempotency_key UNIQUE, meta)
  └─< runs(id, task_id, status, attempt, recover_policy, started_at, finished_at, error)
        └─< steps(id, run_id, task_id, seq, name, role, status, idempotency_key UNIQUE, input, output, attempts)

permission_rules(id, agent, provider_id NULL, caps{thinking_depth, external_services, budget_usd})

notifications(id PK, channel, level, title, body, meta, status, attempts, next_attempt_at, last_error)
notification_dead_letter(id, notification_id, channel, payload, error, failed_at, replayed_at)

audit_logs(id, ts, request_id, actor, action, resource, outcome, meta, ip)

ui_config(settings: 'ui_config' JSON)
themes(id, label, description, css, builtin)
mascots(id, name, description, manifest, sprites, builtin)

usage_records(id, ts, provider_id, provider_label, model, project, task_id, prompt_tokens, completion_tokens, cached_tokens, cost_usd)
checkins(id, provider, name, daily_quota, expires_at, auto_claim, last_claimed_at, status, note)
jobs(id, name, kind, schedule, timezone, stages, enabled, last_run_at, next_run_at, status)
  └─< scheduled_runs(id, job_id, task_id, started_at, status)
backup_records(id, created_at, kind, path, size, checksum, schema_version, ok, note)
chat_sessions(id, title, alias, agent, thinking_depth, thinking_budget, thinking_mode, model_ref, system_prompt, messages)
plugins(id, name, version, status, manifest, checksum, enabled, installed_at)   -- 阶段 7/14 预留
skills(id, name, version, source, target_agent, manifest, installed_at, status) -- 阶段 7 预留
trusted_keys(key_id, public_key, not_before, not_after, revoked)                 -- 阶段 14 预留
```

单写者约定：所有写入经 `Db.write(fn)` 串行队列执行（better-sqlite3 同步事务），避免并发写锁竞争；SQLite 强制 `journal_mode=WAL`、`busy_timeout=5000`。

## 3. 状态机（阶段 1b）

```
Task : PENDING → RUNNING → COMPLETED | FAILED | CANCELLED
                 FAILED  → PENDING（显式重开）
Run  : PENDING → RUNNING → COMPLETED | FAILED | RECOVERING | CANCELLED
                 RECOVERING → RUNNING | COMPLETED | FAILED | CANCELLED
Step : PENDING → RUNNING → COMPLETED | FAILED | SKIPPED | RETRYING
                 RETRYING → RUNNING | FAILED
```

- **幂等**：Task 级 `idempotency_key` 唯一（重复创建返回已有任务）；Step 级幂等键 `${taskId}:${seq}` 固定，steps 表唯一索引。
- **终态判定**：全部 Step 为 COMPLETED/SKIPPED → Run 与 Task 完成；任一 Step FAILED → Run 与 Task 失败。
- **崩溃恢复**（`recoverOnBoot`，进程启动时执行）：对每个 RUNNING/RECOVERING 的 Run 按 `recover_policy`：
  - `rerun`（默认）：RUNNING 的 Step 重置为 PENDING（保留 attempts），Run 回到 RUNNING，启动后自动续跑；
  - `skip`：中断的 Step 与剩余 PENDING Step 标记 SKIPPED，Run/Task 按剩余步骤终结；
  - `fail`：Step 与 Run 置 FAILED，Task 置 FAILED。
- **崩溃注入**：`NEXUS_FAULT_INJECT=crash_in_step` 在 Step 执行中 `SIGKILL`；`tests/unit/state.test.ts` 用真实子进程验证重启后恢复。

## 4. HTTP 接口概览

所有响应带 `x-request-id`；结构化日志逐请求输出 `{ts,level,requestId,method,path,status,ms,ip}`。

| 方法 | 路径 | 分组 | 说明 |
| --- | --- | --- | --- |
| GET | `/healthz` | public | 健康检查 `{status:'ok'}` |
| GET | `/api/auth/status` | public | 是否初始化、模式、公开配置摘要 |
| POST | `/api/auth/setup` | auth | 首次设置主密码，返回恢复密钥 + 会话 Cookie |
| POST | `/api/auth/login` / `logout` | auth/api | 登录（Cookie HttpOnly）/ 注销 |
| POST | `/api/auth/change-password` | api | re-key：重新加密全部凭证，返回耗时/新恢复密钥 |
| POST | `/api/auth/recover` | auth | 恢复密钥重置主密码并重加密 |
| POST | `/api/mode/probe` | auth | 服务器地址探测（healthz/TLS/auth） |
| POST | `/api/device/code` / `token` | auth | 设备授权发起 / 轮询 |
| POST | `/api/device/approve` / `deny` / `:id/revoke` | api | 终端授权审批与吊销 |
| GET/POST | `/api/providers`，PUT `/api/providers/routes` | api | 供应商与路由表 |
| GET/PUT/POST | `/api/prompts`，`/api/prompts/preview` | api | 三层提示词与合并预览 |
| POST | `/api/translate` | api | 翻译 / 回译（失败返回原文+提示） |
| POST | `/api/chat` | api | 经网关调用模型（权限矩阵 403、超时 504） |
| GET | `/api/usage` | api | 用量聚合（模型/项目/缓存命中率） |
| GET/POST | `/api/tasks`、`/api/tasks/boot`、`/api/tasks/:id` | api | 任务与 Boot 编排 |
| GET/POST | `/api/personas`、`/api/permissions` | api | 人设与权限矩阵 |
| GET/POST | `/api/checkins`、`/claim`、`/claim-all` | api | 福利聚合 |
| GET/POST | `/api/notifications`、`/test`、`/dead-letters/:id/replay` | api | 通知中心与死信重投 |
| GET/POST | `/api/system/metrics`、`/api/jobs`、`/api/jobs/:id/run|toggle` | api | 监控与定时任务 |
| GET/POST | `/api/backups`、`/api/backups/restore` | api | 备份与恢复（密码不匹配 409） |
| GET | `/api/audit` | api | 审计查询（limit/action/outcome/since） |
| GET/PUT/POST | `/api/ui/config`、`/api/ui/background`、`/api/ui/themes`、`/api/ui/mascots` | api | 外观中心 |
| GET | `/api/ui/public`、`/api/ui/themes/:id/css`、`/api/ui/mascot/:id/sprite/:state`、`/api/ui/background/:file` | public | 匿名只读（白名单字段，限流 60/min/IP） |
| POST | `/api/webhook/:channel` | webhook | HMAC-SHA256 签名 + 时间戳窗口 ±5min |
| GET | `/api/events` | api | SSE：`notification` / `agent_status` / `task_update` / `job_run` |
| GET | `/api/settings/overview` | api | 时区、webhook 密钥、数据目录等（仅登录） |

分组限流：public 60/min/IP；auth 20/min/IP；api 600/min/IP（`NEXUS_RATE_API_PER_MIN` 可调）；webhook 120/min/IP。API 组使用 Cookie 时，非 GET 请求必须带 `X-Nexus-CSRF: 1` 且 Origin 同源。

## 5. 无障碍与移动端

- 关键操作按钮均为真实 `<button>`，表单单字段有 `<label>`；
- 移动端视口 ≤820px 切换为底部 Tab（7 个一级入口横向滚动），内容区预留安全区；
- 模型选择使用「供应商 · 模型」两级拼接文本（`label · model`），避免 Octopus #353/#389 的“只显示模型名 → 回落默认供应商”。
- 已知待补：登录表单缺少隐藏 username 字段（浏览器辅助功能提示），后续补 `<input type="text" autocomplete="username" hidden>`。
