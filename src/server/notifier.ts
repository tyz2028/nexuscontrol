import { Db } from './db.js';
import { EventBus } from './events.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';
import { Faults } from './fault.js';
import { sha256Base64Url } from './crypto.js';

export interface NotificationPayload {
  id: string; // 幂等键
  level: 'info' | 'warn' | 'error';
  title: string;
  body: string;
  meta?: Record<string, unknown>;
}

export interface DeliveryResult {
  status: 'delivered' | 'retrying' | 'dead';
  attempt: number;
  error?: string;
}

export type ChannelHandler = (payload: NotificationPayload, meta: Record<string, unknown>) => Promise<void>;

export interface Notifier {
  readonly channel: string;
  send(payload: NotificationPayload): Promise<DeliveryResult>;
  register(handler: ChannelHandler): void;
}

interface NotificationRow {
  id: string;
  channel: string;
  level: string;
  title: string;
  body: string;
  meta: string;
  status: 'pending' | 'delivered' | 'retrying' | 'dead';
  attempts: number;
  next_attempt_at: number | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** 退避间隔：1m / 5m / 30m（以 retryBaseMs 为基数，测试可缩短） */
export const BACKOFF_FACTORS = [1, 5, 30] as const;
export const MAX_ATTEMPTS = 4; // 首次 + 3 次重试，仍失败进死信

/** 单个渠道的 Notifier 实现（ADR-003） */
export class ChannelNotifier implements Notifier {
  private handler?: ChannelHandler;
  constructor(
    readonly channel: string,
    private readonly service: NotificationService,
  ) {}

  register(handler: ChannelHandler): void {
    this.handler = handler;
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    if (!this.handler) {
      return { status: 'dead', attempt: 1, error: `渠道 ${this.channel} 未注册处理器` };
    }
    try {
      await this.handler(payload, payload.meta ?? {});
      return { status: 'delivered', attempt: 1 };
    } catch (err) {
      return { status: 'retrying', attempt: 1, error: (err as Error).message };
    }
  }

  get handlerRef(): ChannelHandler | undefined {
    return this.handler;
  }
}

export class NotificationService {
  private notifiers = new Map<string, ChannelNotifier>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly faults: Faults,
    private readonly retryBaseMs = 60_000,
  ) {}

  /** 渠道注册：启动时各渠道实现 register() */
  registerChannel(channel: string, handler?: ChannelHandler): ChannelNotifier {
    const notifier = new ChannelNotifier(channel, this);
    // inapp 渠道由站内 SSE 推送承接，默认处理器为空操作
    if (!handler && channel === 'inapp') handler = async () => undefined;
    if (handler) notifier.register(handler);
    this.notifiers.set(channel, notifier);
    return notifier;
  }

  channels(): string[] {
    return [...this.notifiers.keys()];
  }

  /** 入队（按 payload.id 幂等），返回当前投递结果 */
  async notify(channel: string, payload: NotificationPayload): Promise<DeliveryResult> {
    const existing = this.db.read((d) => d.prepare('SELECT * FROM notifications WHERE id = ?').get(payload.id) as NotificationRow | undefined);
    if (existing) {
      if (existing.status === 'delivered') return { status: 'delivered', attempt: existing.attempts };
      if (existing.status === 'dead') return { status: 'dead', attempt: existing.attempts, error: existing.last_error ?? undefined };
      return this.attempt(existing);
    }
    const now = Date.now();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO notifications (id, channel, level, title, body, meta, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(payload.id, channel, payload.level, payload.title, payload.body, safeJson(payload.meta), now, new Date(now).toISOString(), new Date(now).toISOString()),
    );
    const row = this.db.read((d) => d.prepare('SELECT * FROM notifications WHERE id = ?').get(payload.id) as NotificationRow);
    return this.attempt(row);
  }

  private async attempt(row: NotificationRow): Promise<DeliveryResult> {
    const notifier = this.notifiers.get(row.channel);
    const payload: NotificationPayload = {
      id: row.id,
      level: row.level as NotificationPayload['level'],
      title: row.title,
      body: row.body,
      meta: parseJson<Record<string, unknown>>(row.meta, {}),
    };
    const nextAttempts = row.attempts + 1;
    let error: string | undefined;
    let delivered = false;

    if (!notifier || !notifier.handlerRef) {
      error = `渠道 ${row.channel} 未注册`;
    } else if (this.faults.has('notifier_fail') && row.channel !== 'inapp') {
      error = `故障注入：渠道 ${row.channel} 投递失败`;
    } else {
      try {
        await notifier.handlerRef(payload, payload.meta ?? {});
        delivered = true;
      } catch (err) {
        error = (err as Error).message || '未知投递错误';
      }
    }

    const now = Date.now();
    if (delivered) {
      await this.db.write((d) =>
        d.prepare("UPDATE notifications SET status = 'delivered', attempts = ?, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(nextAttempts, new Date(now).toISOString(), row.id),
      );
      this.bus.publish('notification', { id: row.id, channel: row.channel, title: row.title, level: row.level, status: 'delivered' });
      return { status: 'delivered', attempt: nextAttempts };
    }

    if (nextAttempts >= MAX_ATTEMPTS) {
      await this.db.write((d) => {
        d.prepare("UPDATE notifications SET status = 'dead', attempts = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(nextAttempts, error ?? null, new Date(now).toISOString(), row.id);
        d.prepare(
          'INSERT INTO notification_dead_letter (id, notification_id, channel, payload, error, failed_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuid('dl'), row.id, row.channel, safeJson(payload), error ?? null, nowIso());
      });
      this.bus.publish('notification', { id: row.id, channel: row.channel, title: row.title, level: row.level, status: 'dead' });
      return { status: 'dead', attempt: nextAttempts, error };
    }

    const factor = BACKOFF_FACTORS[Math.min(nextAttempts - 1, BACKOFF_FACTORS.length - 1)];
    const nextAt = now + this.retryBaseMs * factor;
    await this.db.write((d) =>
      d.prepare("UPDATE notifications SET status = 'retrying', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?").run(nextAttempts, error ?? null, nextAt, new Date(now).toISOString(), row.id),
    );
    this.bus.publish('notification', { id: row.id, channel: row.channel, title: row.title, level: row.level, status: 'retrying' });
    return { status: 'retrying', attempt: nextAttempts, error };
  }

  /** 扫描到期重试记录（后台 tick 调用；测试可手动调用） */
  async tick(now = Date.now()): Promise<DeliveryResult[]> {
    const due = this.db.read((d) => d.prepare("SELECT * FROM notifications WHERE status = 'retrying' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?").all(now) as NotificationRow[]);
    const results: DeliveryResult[] = [];
    for (const row of due) results.push(await this.attempt(row));
    return results;
  }

  start(intervalMs = 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async list(limit = 50): Promise<NotificationRow[]> {
    return this.db.read((d) => d.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?').all(limit) as NotificationRow[]);
  }

  async deadLetters(limit = 50) {
    return this.db.read((d) => d.prepare('SELECT * FROM notification_dead_letter ORDER BY failed_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]);
  }

  /** 死信重投：构建派生 id 重新入队，原记录标记 replayed_at */
  async replayDeadLetter(deadLetterId: string): Promise<DeliveryResult | undefined> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM notification_dead_letter WHERE id = ?').get(deadLetterId) as { id: string; notification_id: string; channel: string; payload: string; replayed_at: string | null } | undefined);
    if (!row) return undefined;
    const payload = parseJson<NotificationPayload>(row.payload, { id: row.notification_id, level: 'info', title: '', body: '' });
    const derivedId = `${row.notification_id}:replay:${sha256Base64Url(String(Date.now())).slice(0, 8)}`;
    await this.db.write((d) => d.prepare('UPDATE notification_dead_letter SET replayed_at = ? WHERE id = ?').run(nowIso(), row.id));
    return this.notify(row.channel, { ...payload, id: derivedId });
  }
}
