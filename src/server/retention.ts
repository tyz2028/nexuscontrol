import fs from 'node:fs';
import path from 'node:path';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { BackupService } from './backup.js';

export interface RetentionPolicy {
  auditDays: number;
  notificationDays: number;
  logsDays: number;
  backupDays: number;
  backupMax: number;
}

export interface RetentionReport {
  policy: RetentionPolicy;
  deleted: Record<string, number>;
  backupsPruned: number;
  ranAt: string;
}

const DEFAULTS: RetentionPolicy = { auditDays: 90, notificationDays: 30, logsDays: 30, backupDays: 30, backupMax: 20 };
const KEYS: Record<keyof RetentionPolicy, string> = {
  auditDays: 'retention_audit_days',
  notificationDays: 'retention_notification_days',
  logsDays: 'retention_logs_days',
  backupDays: 'retention_backup_days',
  backupMax: 'retention_backup_max',
};

/** 数据保留与清理：按天数/数量清理审计、通知、调用日志、终端日志、告警与旧备份文件 */
export class RetentionService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly backup: BackupService,
  ) {}

  policy(): RetentionPolicy {
    const out = { ...DEFAULTS };
    for (const k of Object.keys(KEYS) as (keyof RetentionPolicy)[]) {
      const raw = this.db.get(KEYS[k]);
      if (raw !== undefined && raw !== null && raw !== '') {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) out[k] = Math.floor(n);
      }
    }
    return out;
  }

  async setPolicy(patch: Partial<RetentionPolicy>): Promise<RetentionPolicy> {
    for (const k of Object.keys(KEYS) as (keyof RetentionPolicy)[]) {
      if (patch[k] === undefined) continue;
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`保留策略 ${k} 必须为非负数`);
      await this.db.set(KEYS[k], String(Math.floor(n)));
    }
    return this.policy();
  }

  private cutoff(days: number, now: number): string {
    return new Date(now - days * 86400_000).toISOString();
  }

  async run(now = Date.now()): Promise<RetentionReport> {
    const policy = this.policy();
    const deleted: Record<string, number> = {};
    const del = async (label: string, sql: string, cutoff: string) => {
      const info = await this.db.write((d) => d.prepare(sql).run(cutoff));
      deleted[label] = Number(info.changes ?? 0);
    };
    if (policy.auditDays > 0) await del('audit', 'DELETE FROM audit_logs WHERE ts < ?', this.cutoff(policy.auditDays, now));
    if (policy.notificationDays > 0) {
      const cutoff = this.cutoff(policy.notificationDays, now);
      await del('notifications', "DELETE FROM notifications WHERE status IN ('delivered','dead') AND updated_at < ?", cutoff);
      await del('deadLetters', 'DELETE FROM notification_dead_letter WHERE failed_at < ?', cutoff);
    }
    if (policy.logsDays > 0) {
      const cutoff = this.cutoff(policy.logsDays, now);
      await del('pluginCalls', 'DELETE FROM plugin_calls WHERE ts < ?', cutoff);
      await del('connectorCalls', 'DELETE FROM connector_calls WHERE ts < ?', cutoff);
      await del('terminalLogs', 'DELETE FROM terminal_logs WHERE ended_at IS NOT NULL AND ended_at < ?', cutoff);
      await del('resolvedAlerts', "DELETE FROM alerts WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?", cutoff);
    }

    // 备份清理：先按天数，再按数量保留最新 backupMax 份
    let backupsPruned = 0;
    const backups = this.backup.list();
    const backupRoot = path.resolve(path.join(this.cfg.dataDir, 'backups'));
    const removeBackup = async (b: { id: string; path: string }) => {
      const resolved = path.resolve(b.path);
      if (resolved.startsWith(backupRoot) && fs.existsSync(resolved)) fs.rmSync(resolved, { force: true });
      await this.db.write((d) => d.prepare('DELETE FROM backup_records WHERE id = ?').run(b.id));
      backupsPruned += 1;
    };
    const keep: typeof backups = [];
    for (const b of backups) {
      if (policy.backupDays > 0 && new Date(b.created_at).getTime() < now - policy.backupDays * 86400_000) {
        await removeBackup(b);
      } else {
        keep.push(b);
      }
    }
    if (policy.backupMax > 0 && keep.length > policy.backupMax) {
      for (const b of keep.slice(policy.backupMax)) await removeBackup(b);
    }

    return { policy, deleted, backupsPruned, ranAt: new Date(now).toISOString() };
  }
}
