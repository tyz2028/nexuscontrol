# 审计日志规范（阶段 1b 定义，阶段 7 落地清理调度）

## 记录格式

写入 `audit_logs` 表，字段固定：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK | 自增 |
| `ts` | TEXT (ISO-8601 UTC) | 事件时间 |
| `request_id` | TEXT | 贯穿 HTTP 请求、Agent 调用、通知投递的请求 ID（响应头 `x-request-id` 同值） |
| `actor` | TEXT | `system` / `anonymous` / `admin` / `setup` / `recovery` / `webhook` / `user:<id>` / `device` |
| `action` | TEXT | 点分命名，如 `auth.login`、`auth.change_password`、`provider.create`、`permission.set`、`task.boot`、`backup.restore`、`webhook.rejected`、`ui.background`、`auth.bootstrap` |
| `resource` | TEXT NULL | 受影响对象 ID（任务/供应商/备份/文件名等） |
| `outcome` | TEXT | `ok` / `denied` / `error` |
| `meta` | TEXT (JSON) | 附加信息；**不得写入密钥、密码、令牌明文**（登录失败只记原因类别） |
| `ip` | TEXT NULL | 来源 IP，按 `NEXUS_TRUST_PROXY` 解析 |

结构化运行日志（stdout）与审计日志分开：运行日志用于排障（含请求耗时、慢请求、异常栈），审计日志只记安全相关事实，落库可查询。

## 必须记审计的动作（当前实现）

- 认证：`auth.bootstrap`（环境变量初始化）、`auth.setup`、`auth.login`（成功/失败）、`auth.change_password`、`auth.recover`
- 设备授权：`device.approve`、`device.authorized`、`device.revoke`
- 安全拒绝：`webhook.rejected`、`chat`（权限拒绝，outcome=denied）、`backup.restore`（密码不匹配 outcome=denied）
- 配置与数据：`provider.create`、`permission.set`、`task.boot`、`ui.background`、`backup.create`、`mode.probe`

阶段 7 落地时补充：插件安装/卸载/提权审批、Skills 安装、外部服务调用。

## 保留期限

- 默认保留 **90 天**（`AuditService.purgeExpired`，`defaultRetentionDays = 90`）。
- 保留期限与阶段 10「数据保留与自动清理」统一配置；当前为库方法，由阶段 10 接入定时任务（每日清理）。

## 查询接口

`GET /api/audit`（需登录，API 分组限流）

| 参数 | 说明 |
| --- | --- |
| `limit` | 1–500，默认 100 |
| `action` | 模糊匹配（`LIKE %值%`），如 `webhook.rejected` |
| `actor` | 精确匹配 |
| `outcome` | `ok` / `denied` / `error` |
| `since` | ISO 时间，只返回该时间之后 |

返回：`{ items: AuditRecord[] }`，按 `id DESC`。控制台「设置与安全 → 审计日志」展示最近 25 条。

## 保证与限制

- 写审计失败（磁盘/锁）不会中断主流程，但运行日志会记录异常；生产建议监控 `audit_logs` 写入失败计数。
- 审计不可修改、不可通过 API 删除；只有超过保留期的清理任务会删除旧记录。
- IP 仅在配置了 `NEXUS_TRUST_PROXY` 时采信 `X-Forwarded-For`，防止伪造来源。
