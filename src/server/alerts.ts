import { Db } from './db.js';
import { NotificationService } from './notifier.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';

interface AlertRow {
  id: string;
  ts: string;
  source: string;
  level: string;
  title: string;
  body: string;
  status: string;
  task_id: string | null;
  meta: string;
  resolved_at: string | null;
}

export interface Alert {
  id: string;
  ts: string;
  source: string;
  level: string;
  title: string;
  body: string;
  status: string;
  taskId: string | null;
  meta: Record<string, unknown>;
  resolvedAt: string | null;
}

function toAlert(r: AlertRow): Alert {
  return {
    id: r.id,
    ts: r.ts,
    source: r.source,
    level: r.level,
    title: r.title,
    body: r.body,
    status: r.status,
    taskId: r.task_id,
    meta: parseJson(r.meta, {}),
    resolvedAt: r.resolved_at,
  };
}

export interface BudgetRule {
  id: string;
  scope: 'global' | 'agent' | 'provider';
  scopeId: string;
  window: 'day' | 'month';
  limitUsd: number;
  thresholds: number[];
  enabled: boolean;
  lastFired: Record<string, number[]>;
  createdAt: string;
  updatedAt: string;
}

interface BudgetRow {
  id: string;
  scope: string;
  scope_id: string;
  window: string;
  limit_usd: number;
  thresholds: string;
  enabled: number;
  last_fired: string;
  created_at: string;
  updated_at: string;
}

function toBudget(r: BudgetRow): BudgetRule {
  return {
    id: r.id,
    scope: r.scope as BudgetRule['scope'],
    scopeId: r.scope_id,
    window: r.window as BudgetRule['window'],
    limitUsd: r.limit_usd,
    thresholds: parseJson<number[]>(r.thresholds, [80, 100]),
    enabled: Boolean(r.enabled),
    lastFired: parseJson<Record<string, number[]>>(r.last_fired, {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** 告警与预算预警：写入 alerts 表，并通过站内/已配置的外部渠道联动通知 */
export class AlertService {
  constructor(
    private readonly db: Db,
    private readonly notifier: NotificationService,
  ) {}

  list(limit = 100, status?: string): Alert[] {
    const rows = status
      ? (this.db.read((d) => d.prepare('SELECT * FROM alerts WHERE status = ? ORDER BY ts DESC LIMIT ?').all(status, limit)) as AlertRow[])
      : (this.db.read((d) => d.prepare('SELECT * FROM alerts ORDER BY ts DESC LIMIT ?').all(limit)) as AlertRow[]);
    return rows.map(toAlert);
  }

  openCount(): number {
    return this.db.read((d) => (d.prepare("SELECT COUNT(*) c FROM alerts WHERE status = 'open'").get() as { c: number }).c);
  }

  /** 通知渠道联动：inapp 必发，外部渠道仅在已配置时发送 */
  async dispatch(payload: { id: string; level: 'info' | 'warn' | 'error'; title: string; body: string; meta?: Record<string, unknown> }, opts: { inapp?: boolean } = {}): Promise<void> {
    const channels: string[] = [];
    if (opts.inapp !== false) channels.push('inapp');
    if (this.db.get('webhook_url')) channels.push('webhook');
    if (this.db.get('notify_telegram_token') && this.db.get('notify_telegram_chat')) channels.push('telegram');
    if (this.db.get('notify_feishu_webhook')) channels.push('feishu');
    for (const ch of channels) {
      await this.notifier.notify(ch, { ...payload, meta: { ...(payload.meta ?? {}) } });
    }
  }

  async create(input: { source: string; level?: string; title: string; body?: string; taskId?: string | null; meta?: Record<string, unknown>; notify?: boolean }): Promise<Alert> {
    const id = uuid('alert');
    const ts = nowIso();
    const level = ['info', 'warn', 'error', 'critical'].includes(String(input.level)) ? String(input.level) : 'warn';
    await this.db.write((d) =>
      d
        .prepare("INSERT INTO alerts (id, ts, source, level, title, body, status, task_id, meta) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)")
        .run(id, ts, input.source, level, input.title.slice(0, 200), (input.body ?? '').slice(0, 2000), input.taskId ?? null, safeJson(input.meta ?? {})),
    );
    if (input.notify !== false) {
      await this.dispatch({ id: `alert:${id}`, level: level === 'info' ? 'info' : level === 'warn' ? 'warn' : 'error', title: input.title, body: input.body ?? '', meta: { alertId: id, source: input.source } });
    }
    return toAlert(this.db.read((d) => d.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow));
  }

  async setStatus(id: string, status: 'ack' | 'resolved'): Promise<Alert> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow | undefined);
    if (!row) throw new Error('告警不存在');
    await this.db.write((d) => d.prepare('UPDATE alerts SET status = ?, resolved_at = ? WHERE id = ?').run(status, status === 'resolved' ? nowIso() : null, id));
    return toAlert(this.db.read((d) => d.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow));
  }
}

export class BudgetService {
  constructor(
    private readonly db: Db,
    private readonly alerts: AlertService,
  ) {}

  rules(): BudgetRule[] {
    return this.db.read((d) => d.prepare('SELECT * FROM budget_rules ORDER BY created_at DESC').all() as BudgetRow[]).map(toBudget);
  }

  async saveRule(input: { id?: string; scope?: string; scopeId?: string; window?: string; limitUsd?: number; thresholds?: number[]; enabled?: boolean }): Promise<BudgetRule> {
    const scope = String(input.scope ?? 'global');
    if (!['global', 'agent', 'provider'].includes(scope)) throw new Error('预算范围仅支持 global / agent / provider');
    const window = String(input.window ?? 'month');
    if (!['day', 'month'].includes(window)) throw new Error('预算周期仅支持 day / month');
    const limitUsd = Number(input.limitUsd);
    if (!Number.isFinite(limitUsd) || limitUsd <= 0) throw new Error('预算上限必须为正数');
    const thresholds = (input.thresholds ?? [80, 100]).map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    if (!thresholds.length) throw new Error('至少需要一个阈值百分比');
    const scopeId = String(input.scopeId ?? '');
    const existing = input.id
      ? (this.db.read((d) => d.prepare('SELECT * FROM budget_rules WHERE id = ?').get(input.id) as BudgetRow | undefined))
      : (this.db.read((d) => d.prepare('SELECT * FROM budget_rules WHERE scope = ? AND scope_id = ? AND window = ?').get(scope, scopeId, window) as BudgetRow | undefined));
    const id = existing?.id ?? input.id ?? uuid('budget');
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO budget_rules (id, scope, scope_id, window, limit_usd, thresholds, enabled, last_fired, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET scope=excluded.scope, scope_id=excluded.scope_id, window=excluded.window, limit_usd=excluded.limit_usd,
             thresholds=excluded.thresholds, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        )
        .run(id, scope, scopeId, window, limitUsd, safeJson(thresholds), input.enabled === false ? 0 : existing?.enabled ?? 1, existing?.last_fired ?? '{}', existing?.created_at ?? now, now),
    );
    return toBudget(this.db.read((d) => d.prepare('SELECT * FROM budget_rules WHERE id = ?').get(id) as BudgetRow));
  }

  async removeRule(id: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM budget_rules WHERE id = ?').run(id));
  }

  /** 当前周期起始 ISO 时间（UTC 日/月） */
  private windowStart(window: string, now = new Date()): string {
    if (window === 'day') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  }

  private periodKey(window: string, now = new Date()): string {
    return window === 'day' ? now.toISOString().slice(0, 10) : now.toISOString().slice(0, 7);
  }

  spendFor(scope: string, scopeId: string, window: string, now = new Date()): number {
    const start = this.windowStart(window, now);
    const row = this.db.read((d) => {
      if (scope === 'agent') return d.prepare('SELECT COALESCE(SUM(cost_usd),0) s FROM usage_records WHERE ts >= ? AND project = ?').get(start, scopeId) as { s: number };
      if (scope === 'provider') return d.prepare('SELECT COALESCE(SUM(cost_usd),0) s FROM usage_records WHERE ts >= ? AND provider_id = ?').get(start, scopeId) as { s: number };
      return d.prepare('SELECT COALESCE(SUM(cost_usd),0) s FROM usage_records WHERE ts >= ?').get(start) as { s: number };
    });
    return Number(row?.s ?? 0);
  }

  summary(now = new Date()) {
    return this.rules().map((r) => {
      const spent = this.spendFor(r.scope, r.scopeId, r.window, now);
      return { ...r, spentUsd: Number(spent.toFixed(6)), percent: r.limitUsd > 0 ? Number(((spent / r.limitUsd) * 100).toFixed(2)) : 0 };
    });
  }

  /** 评估所有启用规则：跨过新阈值时告警（period+threshold 幂等，不重复触发） */
  async evaluate(now = new Date()): Promise<{ fired: { ruleId: string; threshold: number; percent: number; spentUsd: number; limitUsd: number }[] }> {
    const fired: { ruleId: string; threshold: number; percent: number; spentUsd: number; limitUsd: number }[] = [];
    for (const r of this.rules()) {
      if (!r.enabled) continue;
      const spent = this.spendFor(r.scope, r.scopeId, r.window, now);
      const percent = (spent / r.limitUsd) * 100;
      const key = this.periodKey(r.window, now);
      const already = r.lastFired[key] ?? [];
      const newly = r.thresholds.filter((t) => percent >= t && !already.includes(t));
      if (newly.length) {
        const maxT = Math.max(...newly);
        const label = r.scope === 'global' ? '全局' : `${r.scope}:${r.scopeId}`;
        await this.alerts.create({
          source: 'budget',
          level: percent >= 100 ? 'error' : 'warn',
          title: `预算预警：${label} 已使用 ${percent.toFixed(1)}%（阈值 ${maxT}%）`,
          body: `当前周期（${key}）已花费 $${spent.toFixed(4)} / 上限 $${r.limitUsd}，触发阈值 ${newly.join('%、')}%。`,
          meta: { ruleId: r.id, scope: r.scope, scopeId: r.scopeId, window: r.window, percent, thresholds: newly },
        });
        const next = { ...r.lastFired, [key]: [...already, ...newly].sort((a, b) => a - b) };
        await this.db.write((d) => d.prepare('UPDATE budget_rules SET last_fired = ?, updated_at = ? WHERE id = ?').run(safeJson(next), nowIso(), r.id));
        fired.push({ ruleId: r.id, threshold: maxT, percent, spentUsd: spent, limitUsd: r.limitUsd });
      }
    }
    return { fired };
  }
}
