import { Db } from './db.js';
import { nowIso, safeJson } from './util.js';

export interface AuditInput {
  requestId?: string | null;
  actor: string;
  action: string;
  resource?: string | null;
  outcome?: 'ok' | 'denied' | 'error' | string;
  meta?: Record<string, unknown>;
  ip?: string | null;
}

export interface AuditRecord {
  id: number;
  ts: string;
  request_id: string | null;
  actor: string;
  action: string;
  resource: string | null;
  outcome: string;
  meta: string;
  ip: string | null;
}

/** 审计日志：格式/保留期限/查询接口在阶段 1b 定义（docs/audit-log.md） */
export class AuditService {
  constructor(
    private readonly db: Db,
    private readonly defaultRetentionDays = 90,
  ) {}

  async log(input: AuditInput): Promise<void> {
    try {
      await this.db.write((d) =>
        d
          .prepare('INSERT INTO audit_logs (ts, request_id, actor, action, resource, outcome, meta, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(nowIso(), input.requestId ?? null, input.actor, input.action, input.resource ?? null, input.outcome ?? 'ok', safeJson(input.meta), input.ip ?? null),
      );
    } catch {
      /* 审计写入失败不应中断主流程，但错误会由调用方日志记录 */
    }
  }

  query(opts: { limit?: number; action?: string; actor?: string; since?: string; outcome?: string } = {}): AuditRecord[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.action) {
      where.push('action LIKE ?');
      params.push(`%${opts.action}%`);
    }
    if (opts.actor) {
      where.push('actor = ?');
      params.push(opts.actor);
    }
    if (opts.since) {
      where.push('ts >= ?');
      params.push(opts.since);
    }
    if (opts.outcome) {
      where.push('outcome = ?');
      params.push(opts.outcome);
    }
    const sql = `SELECT * FROM audit_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return this.db.read((d) => d.prepare(sql).all(...params, limit) as AuditRecord[]);
  }

  /** 清理超过保留期的审计日志，返回删除条数 */
  async purgeExpired(now = new Date(), retentionDays = this.defaultRetentionDays): Promise<number> {
    const cutoff = new Date(now.getTime() - retentionDays * 86400_000).toISOString();
    return this.db.write((d) => d.prepare('DELETE FROM audit_logs WHERE ts < ?').run(cutoff).changes);
  }
}
