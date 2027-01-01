# ADR-003 Notifier 契约

- 状态：已定稿（阶段 0，阶段 1b 实现）
- 相关：阶段 2 预算预警、阶段 5 福利/预算、阶段 9 告警、阶段 10 备份告警

## 接口
```ts
interface Notifier {
  readonly channel: string; // 'telegram' | 'feishu' | 'email' | 'webhook' | 'inapp' ...
  send(payload: NotificationPayload): Promise<DeliveryResult>;
  register(handler: ChannelHandler): void;
}
interface NotificationPayload {
  id: string; // 幂等键
  level: 'info' | 'warn' | 'error';
  title: string;
  body: string;
  meta?: Record<string, unknown>;
}
interface DeliveryResult {
  status: 'delivered' | 'retrying' | 'dead';
  attempt: number;
  error?: string;
}
```

## 决策
- 投递语义 **at-least-once**；`payload.id` 为幂等键，重复入队不产生第二条记录。
- 渠道实现各自 `register(handler)` 注册到 `NotifierRegistry`；`send()` 按 `channel` 路由。
- 首投失败后指数退避：**1m / 5m / 30m**，第 3 次退避后（累计 4 次尝试）仍失败 → 进死信队列；在重试窗口内状态为 `retrying`。
- 死信写入 `notification_dead_letter` 表，控制台可查询、可重投（重投重置 attempts 并保留原 id 的派生子 id）。
- 预算预警、告警、备份校验、定时任务结果统一走本抽象，不直连具体渠道。
- 测试通过 `NEXUS_RETRY_MS` 覆盖退避基数（默认 60000）。

## 理由
- 契约最小化，渠道可插拔；at-least-once + 幂等键是 IM/邮件场景的常规做法（参考 WorkFLowWeave 通知阶段与 OpenSquad 外部渠道适配）。

## 后果
- 下游需容忍重复通知（按 payload.id 去重）。
- 需要定时扫描到期重试记录的任务（内置 1s tick，可配置）。

## 验收
- `tests/unit/notifier.test.ts`：失败退避 3 次后进死信；重投成功；同 id 不重复入队。
