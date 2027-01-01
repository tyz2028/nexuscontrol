import { Db } from './db.js';
import { EventBus } from './events.js';
import { TaskService } from './state.js';
import { Orchestrator } from './orchestrator.js';
import { NotificationService } from './notifier.js';
import { collectMetrics } from './metrics.js';
import { nowIso, uuid, safeJson, parseJson } from './util.js';

export type StageName = 'collect' | 'analyze' | 'summarize' | 'notify' | 'archive';
export const STAGE_ORDER: StageName[] = ['collect', 'analyze', 'summarize', 'notify', 'archive'];

export interface JobRow {
  id: string;
  name: string;
  kind: 'interval' | 'daily' | 'once';
  schedule: string;
  timezone: string;
  stages: string;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string | null;
  status: string;
  created_at: string;
}

/** 计算某时区相对 UTC 的偏移（分钟） */
function tzOffsetMinutes(tz: string, date: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return (asUtc - date.getTime()) / 60000;
}

/** 计算用户时区下下一次 HH:MM 触发时间（DST 由每次计算时的偏移自然处理） */
export function nextDailyAt(hh: number, mm: number, tz: string, from = new Date()): Date {
  const off = tzOffsetMinutes(tz, from);
  const local = new Date(from.getTime() + off * 60000);
  let cand = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hh, mm, 0));
  cand = new Date(cand.getTime() - off * 60000);
  if (cand.getTime() <= from.getTime()) {
    const nextDay = new Date(cand.getTime() + 86400_000);
    const off2 = tzOffsetMinutes(tz, nextDay);
    cand = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, hh, mm, 0) - off2 * 60000);
  }
  return cand;
}

export function computeNextRun(job: Pick<JobRow, 'kind' | 'schedule' | 'timezone'>, from = new Date()): Date | null {
  if (job.kind === 'interval') {
    const sec = Math.max(10, Number(job.schedule) || 60);
    return new Date(from.getTime() + sec * 1000);
  }
  if (job.kind === 'once') {
    const t = new Date(job.schedule);
    return Number.isNaN(t.getTime()) || t <= from ? null : t;
  }
  if (job.kind === 'daily') {
    const m = /^(\d{1,2}):(\d{2})$/.exec(job.schedule.trim());
    if (!m) return null;
    return nextDailyAt(Number(m[1]), Number(m[2]), job.timezone || 'Asia/Shanghai', from);
  }
  return null;
}

export interface JobRunResult {
  jobId: string;
  taskId: string;
  status: string;
  outputs: Partial<Record<StageName, Record<string, unknown>>>;
}

/**
 * 定时任务（阶段 9 精简版）：五阶段编排 采集 → 分析 → 汇总 → 通知 → 归档。
 * 复用 Task/Run/Step 状态机与 Notifier 抽象；各阶段可裁剪/跳过；中断后按状态机续跑。
 */
export class SchedulerService {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly tasks: TaskService,
    private readonly orchestrator: Orchestrator,
    private readonly notifier: NotificationService,
    private readonly bus: EventBus,
  ) {}

  async seed(): Promise<void> {
    if (this.db.get('jobs_seeded')) return;
    await this.createJob({ name: '每日健康巡检', kind: 'daily', schedule: '09:00', timezone: 'Asia/Shanghai', stages: { collect: true, analyze: true, summarize: true, notify: true, archive: false } });
    await this.db.set('jobs_seeded', '1');
  }

  listJobs(): JobRow[] {
    return this.db.read((d) => d.prepare('SELECT * FROM jobs ORDER BY created_at').all() as JobRow[]);
  }

  getJob(id: string): JobRow | undefined {
    return this.db.read((d) => d.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined);
  }

  async createJob(input: { name: string; kind: JobRow['kind']; schedule: string; timezone?: string; stages?: Partial<Record<StageName, boolean>> }): Promise<JobRow> {
    if (!['interval', 'daily', 'once'].includes(input.kind)) throw new Error('kind 仅支持 interval / daily / once');
    if (input.kind === 'daily' && !/^\d{1,2}:\d{2}$/.test(input.schedule)) throw new Error('daily 的 schedule 需为 HH:MM');
    if (input.kind === 'interval' && !(Number(input.schedule) >= 10)) throw new Error('interval 的 schedule 为秒数且不得小于 10');
    if (input.kind === 'once' && Number.isNaN(new Date(input.schedule).getTime())) throw new Error('once 的 schedule 需为 ISO 时间');
    const stages = { collect: true, analyze: true, summarize: true, notify: true, archive: true, ...(input.stages ?? {}) };
    if (!STAGE_ORDER.some((s) => stages[s])) throw new Error('至少启用一个阶段');
    const id = uuid('job');
    const tz = input.timezone || 'Asia/Shanghai';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      throw new Error(`时区非法: ${tz}`);
    }
    const next = computeNextRun({ kind: input.kind, schedule: input.schedule, timezone: tz });
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO jobs (id, name, kind, schedule, timezone, stages, enabled, next_run_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
        .run(id, input.name, input.kind, input.schedule, tz, safeJson(stages), next ? next.toISOString() : null, 'idle', nowIso()),
    );
    return this.getJob(id)!;
  }

  async deleteJob(id: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM jobs WHERE id = ?').run(id));
  }

  async setEnabled(id: string, enabled: boolean): Promise<JobRow | undefined> {
    const job = this.getJob(id);
    if (!job) return undefined;
    const next = enabled ? computeNextRun(job) : null;
    await this.db.write((d) => d.prepare('UPDATE jobs SET enabled = ?, next_run_at = ? WHERE id = ?').run(enabled ? 1 : 0, next ? next.toISOString() : null, id));
    return this.getJob(id);
  }

  /** 执行一次任务：按启用阶段建 Task/Run/Step 并驱动状态机 */
  async runJob(jobId: string): Promise<JobRunResult> {
    const job = this.getJob(jobId);
    if (!job) throw new Error('任务不存在');
    const stages = parseJson<Record<StageName, boolean>>(job.stages, { collect: true, analyze: true, summarize: true, notify: true, archive: true });
    const active = STAGE_ORDER.filter((s) => stages[s]);
    const bundle = await this.tasks.createTask({
      title: `定时任务: ${job.name}`,
      instruction: job.name,
      role: 'scheduler',
      recoverPolicy: 'rerun',
      meta: { jobId, kind: job.kind, timezone: job.timezone },
      steps: active.map((s) => ({ name: s, role: 'scheduler', input: { jobId } })),
    });
    const ctx: Partial<Record<StageName, Record<string, unknown>>> = {};

    const final = await this.orchestrator.runTask(bundle.task.id, {}, async (step) => {
      const stage = step.name as StageName;
      if (stage === 'collect') {
        const m = collectMetrics(this.db);
        const out = {
          collectedAt: m.ts,
          rssMiB: +(m.rssBytes / 1048576).toFixed(1),
          cpuPct: m.cpu.systemPct,
          memUsedPct: m.memory.usedPct,
          diskUsedPct: m.disk.usedPct,
          tasks: m.tasks,
          notifications: m.notifications,
        };
        ctx.collect = out;
        return out;
      }
      if (stage === 'analyze') {
        const c = (ctx.collect ?? {}) as { rssMiB?: number; diskUsedPct?: number; memUsedPct?: number; tasks?: { failed?: number; stuckRunning?: number } };
        const anomalies: string[] = [];
        if ((c.rssMiB ?? 0) > 200) anomalies.push(`控制台 RSS ${c.rssMiB}MiB 超过 200MiB 目标`);
        if ((c.diskUsedPct ?? 0) > 85) anomalies.push(`磁盘使用率 ${c.diskUsedPct}% 超过 85%`);
        if ((c.memUsedPct ?? 0) > 90) anomalies.push(`内存使用率 ${c.memUsedPct}% 超过 90%`);
        if ((c.tasks?.failed ?? 0) > 0) anomalies.push(`存在 ${c.tasks?.failed} 个失败任务`);
        if ((c.tasks?.stuckRunning ?? 0) > 0) anomalies.push(`存在 ${c.tasks?.stuckRunning} 个 running 残留 Step`);
        const out = { anomalyCount: anomalies.length, anomalies, level: anomalies.length ? 'warn' : 'info' };
        ctx.analyze = out;
        return out;
      }
      if (stage === 'summarize') {
        const a = (ctx.analyze ?? {}) as { anomalies?: string[]; level?: string };
        const c = (ctx.collect ?? {}) as { rssMiB?: number; cpuPct?: number };
        const summary = a.anomalies?.length ? `巡检发现 ${a.anomalies.length} 项异常：${a.anomalies.join('；')}` : `巡检正常：控制台 RSS ${c.rssMiB}MiB，CPU ${c.cpuPct}%`;
        const out = { summary, level: a.level ?? 'info' };
        ctx.summarize = out;
        return out;
      }
      if (stage === 'notify') {
        const s = (ctx.summarize ?? {}) as { summary?: string; level?: 'info' | 'warn' | 'error' };
        const payloadId = `job:${job.id}:${bundle.task.id}`;
        const res = await this.notifier.notify('inapp', {
          id: payloadId,
          level: s.level === 'warn' ? 'warn' : 'info',
          title: `定时任务：${job.name}`,
          body: s.summary ?? '（无汇总）',
          meta: { jobId: job.id, taskId: bundle.task.id },
        });
        const out = { delivery: res, summary: s.summary };
        ctx.notify = out;
        return out;
      }
      // archive
      const out = { archivedAt: nowIso(), report: { collect: ctx.collect, analyze: ctx.analyze, summarize: ctx.summarize, notify: ctx.notify } };
      ctx.archive = out;
      await this.db.set(`job_report:${job.id}`, safeJson(out.report));
      return out;
    });

    const status = final?.task.status ?? 'UNKNOWN';
    await this.db.write((d) => {
      const now = new Date();
      const next = job.enabled ? computeNextRun(job, now) : null;
      d.prepare('UPDATE jobs SET last_run_at = ?, next_run_at = ?, status = ? WHERE id = ?').run(now.toISOString(), next ? next.toISOString() : null, status.toLowerCase(), job.id);
      d.prepare('INSERT INTO scheduled_runs (id, job_id, task_id, started_at, status) VALUES (?, ?, ?, ?, ?)').run(uuid('srun'), job.id, bundle.task.id, nowIso(), status);
    });
    this.bus.publish('job_run', { jobId: job.id, taskId: bundle.task.id, status });
    return { jobId: job.id, taskId: bundle.task.id, status, outputs: ctx };
  }

  /** 扫描到期任务 */
  async tick(now = new Date()): Promise<JobRunResult[]> {
    const due = this.db.read((d) => d.prepare('SELECT * FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?').all(now.toISOString()) as JobRow[]);
    const results: JobRunResult[] = [];
    for (const job of due) {
      // 先推进 next_run_at，避免失败时每个 tick 重复触发
      const next = computeNextRun(job, now);
      await this.db.write((d) => d.prepare('UPDATE jobs SET next_run_at = ? WHERE id = ?').run(next ? next.toISOString() : null, job.id));
      try {
        results.push(await this.runJob(job.id));
      } catch (err) {
        await this.db.write((d) => d.prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(job.id));
      }
    }
    return results;
  }

  start(intervalMs = 15_000): void {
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
}
