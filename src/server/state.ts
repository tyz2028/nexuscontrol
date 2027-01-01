import { Db } from './db.js';
import { EventBus } from './events.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';

export type TaskStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type RunStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'RECOVERING' | 'CANCELLED';
export type StepStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'RETRYING';
export type RecoverPolicy = 'rerun' | 'skip' | 'fail';

export const TASK_STATUSES: TaskStatus[] = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'];
export const RUN_STATUSES: RunStatus[] = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'RECOVERING', 'CANCELLED'];
export const STEP_STATUSES: StepStatus[] = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED', 'RETRYING'];

const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  PENDING: ['RUNNING', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['PENDING'], // 允许显式重开（幂等键换新）
  CANCELLED: [],
};

const RUN_TRANSITIONS: Record<RunStatus, RunStatus[]> = {
  PENDING: ['RUNNING', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED', 'RECOVERING'],
  RECOVERING: ['RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

const STEP_TRANSITIONS: Record<StepStatus, StepStatus[]> = {
  PENDING: ['RUNNING', 'SKIPPED'],
  RUNNING: ['COMPLETED', 'FAILED', 'SKIPPED', 'RETRYING'],
  RETRYING: ['RUNNING', 'FAILED'],
  COMPLETED: [],
  FAILED: [],
  SKIPPED: [],
};

export class StateError extends Error {
  constructor(
    public readonly entity: string,
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`非法状态迁移 ${entity}: ${from} → ${to}`);
    this.name = 'StateError';
  }
}

export function canTransition(kind: 'task' | 'run' | 'step', from: string, to: string): boolean {
  const table = kind === 'task' ? TASK_TRANSITIONS : kind === 'run' ? RUN_TRANSITIONS : STEP_TRANSITIONS;
  return (table as Record<string, string[]>)[from]?.includes(to) ?? false;
}

export function assertTransition(kind: 'task' | 'run' | 'step', from: string, to: string): void {
  if (!canTransition(kind, from, to)) throw new StateError(kind, from, to);
}

export interface TaskRow {
  id: string;
  title: string;
  instruction: string;
  status: TaskStatus;
  role: string | null;
  idempotency_key: string | null;
  meta: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}
export interface RunRow {
  id: string;
  task_id: string;
  status: RunStatus;
  attempt: number;
  recover_policy: RecoverPolicy;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  meta: string;
}
export interface StepRow {
  id: string;
  run_id: string;
  task_id: string;
  seq: number;
  name: string;
  role: string | null;
  status: StepStatus;
  idempotency_key: string;
  input: string;
  output: string;
  error: string | null;
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
}

export interface CreateTaskInput {
  title: string;
  instruction?: string;
  role?: string;
  idempotencyKey?: string;
  recoverPolicy?: RecoverPolicy;
  meta?: Record<string, unknown>;
  steps: { name: string; role?: string; input?: Record<string, unknown> }[];
}

export interface TaskBundle {
  task: TaskRow;
  run: RunRow;
  steps: StepRow[];
}

export interface RecoveryReport {
  recovered: { runId: string; taskId: string; policy: RecoverPolicy; steps: { id: string; name: string; action: string }[] }[];
  terminalized: { runId: string; taskStatus: TaskStatus }[];
}

/** Task / Run / Step 三层状态机（阶段 1b） */
export class TaskService {
  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  private emit(type: string, data: Record<string, unknown>): void {
    this.bus.publish(type, data);
  }

  async createTask(input: CreateTaskInput): Promise<TaskBundle> {
    if (input.idempotencyKey) {
      const existing = this.findByIdempotencyKey(input.idempotencyKey);
      if (existing) return existing;
    }
    const now = nowIso();
    const taskId = uuid('task');
    const runId = uuid('run');
    const policy: RecoverPolicy = input.recoverPolicy ?? 'rerun';
    const steps = input.steps.length ? input.steps : [{ name: 'execute' }];

    await this.db.write((d) => {
      d.prepare(
        `INSERT INTO tasks (id, title, instruction, status, role, idempotency_key, meta, created_at, updated_at)
         VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`,
      ).run(taskId, input.title, input.instruction ?? '', input.role ?? null, input.idempotencyKey ?? null, safeJson(input.meta), now, now);
      d.prepare(
        `INSERT INTO runs (id, task_id, status, attempt, recover_policy, created_at, meta)
         VALUES (?, ?, 'PENDING', 1, ?, ?, ?)`,
      ).run(runId, taskId, policy, now, '{}');
      const stmt = d.prepare(
        `INSERT INTO steps (id, run_id, task_id, seq, name, role, status, idempotency_key, input, output, attempts)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, '{}', 0)`,
      );
      steps.forEach((s, i) => {
        stmt.run(uuid('step'), runId, taskId, i + 1, s.name, s.role ?? input.role ?? null, `${taskId}:${i + 1}`, safeJson(s.input ?? {}));
      });
    });
    const bundle = this.getTaskDetail(taskId)!;
    this.emit('task_update', { taskId, status: bundle.task.status, runId, runStatus: bundle.run.status });
    return bundle;
  }

  findByIdempotencyKey(key: string): TaskBundle | undefined {
    const task = this.db.read((d) => d.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').get(key) as TaskRow | undefined);
    if (!task) return undefined;
    return this.getTaskDetail(task.id);
  }

  getTaskDetail(taskId: string): (TaskBundle & { runs: RunRow[] }) | undefined {
    const task = this.db.read((d) => d.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined);
    if (!task) return undefined;
    const runs = this.db.read((d) => d.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at').all(taskId) as RunRow[]);
    const run = runs[runs.length - 1];
    const steps = run ? this.db.read((d) => d.prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY seq').all(run.id) as StepRow[]) : [];
    return { task, run, steps, runs };
  }

  listTasks(limit = 50): TaskRow[] {
    return this.db.read((d) => d.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit) as TaskRow[]);
  }

  listSteps(runId: string): StepRow[] {
    return this.db.read((d) => d.prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY seq').all(runId) as StepRow[]);
  }

  async startRun(runId: string): Promise<void> {
    await this.db.write((d) => {
      const run = d.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow;
      assertTransition('run', run.status, 'RUNNING');
      const task = d.prepare('SELECT * FROM tasks WHERE id = ?').get(run.task_id) as TaskRow;
      if (task.status === 'PENDING') assertTransition('task', task.status, 'RUNNING');
      const now = nowIso();
      d.prepare("UPDATE runs SET status = 'RUNNING', started_at = coalesce(started_at, ?) WHERE id = ?").run(now, runId);
      if (task.status === 'PENDING') d.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE id = ?").run(now, task.id);
    });
    const run = this.db.read((d) => d.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow);
    this.emit('task_update', { taskId: run.task_id, runId, runStatus: 'RUNNING', taskStatus: 'RUNNING' });
  }

  /** 领取 Step：PENDING → RUNNING，attempts 递增；返回最新 Step */
  async claimStep(stepId: string): Promise<StepRow> {
    const step = await this.db.write((d) => {
      const s = d.prepare('SELECT * FROM steps WHERE id = ?').get(stepId) as StepRow;
      assertTransition('step', s.status, 'RUNNING');
      d.prepare("UPDATE steps SET status = 'RUNNING', attempts = attempts + 1, started_at = ?, error = NULL WHERE id = ?").run(nowIso(), stepId);
      return d.prepare('SELECT * FROM steps WHERE id = ?').get(stepId) as StepRow;
    });
    this.emit('task_update', { taskId: step.task_id, stepId, stepStatus: 'RUNNING' });
    return step;
  }

  async completeStep(stepId: string, output: Record<string, unknown> = {}): Promise<void> {
    const res = await this.db.write((d) => {
      const s = d.prepare('SELECT * FROM steps WHERE id = ?').get(stepId) as StepRow;
      assertTransition('step', s.status, 'COMPLETED');
      const now = nowIso();
      d.prepare("UPDATE steps SET status = 'COMPLETED', output = ?, finished_at = ? WHERE id = ?").run(safeJson(output), now, stepId);
      return this.finalizeRun(d, s.run_id, now);
    });
    this.emit('task_update', { taskId: res?.taskId, stepId, stepStatus: 'COMPLETED', ...res });
  }

  async skipStep(stepId: string, reason = 'skipped'): Promise<void> {
    const res = await this.db.write((d) => {
      const s = d.prepare('SELECT * FROM steps WHERE id = ?').get(stepId) as StepRow;
      assertTransition('step', s.status, 'SKIPPED');
      const now = nowIso();
      d.prepare("UPDATE steps SET status = 'SKIPPED', error = ?, finished_at = ? WHERE id = ?").run(reason, now, stepId);
      return this.finalizeRun(d, s.run_id, now);
    });
    this.emit('task_update', { taskId: res?.taskId, stepId, stepStatus: 'SKIPPED', ...res });
  }

  async failStep(stepId: string, error: string): Promise<void> {
    const res = await this.db.write((d) => {
      const s = d.prepare('SELECT * FROM steps WHERE id = ?').get(stepId) as StepRow;
      if (s.status === 'RUNNING' || s.status === 'RETRYING' || s.status === 'PENDING') {
        assertTransition('step', s.status, 'FAILED');
      }
      const now = nowIso();
      d.prepare("UPDATE steps SET status = 'FAILED', error = ?, finished_at = ? WHERE id = ?").run(error, now, stepId);
      const run = d.prepare('SELECT * FROM runs WHERE id = ?').get(s.run_id) as RunRow;
      if (canTransition('run', run.status, 'FAILED')) {
        d.prepare("UPDATE runs SET status = 'FAILED', error = ?, finished_at = ? WHERE id = ?").run(error, now, run.id);
      }
      if (canTransition('task', (d.prepare('SELECT status FROM tasks WHERE id = ?').get(s.task_id) as { status: TaskStatus }).status, 'FAILED')) {
        d.prepare("UPDATE tasks SET status = 'FAILED', updated_at = ?, completed_at = ? WHERE id = ?").run(now, now, s.task_id);
      }
      return { taskId: s.task_id, runId: run.id, taskStatus: 'FAILED', runStatus: 'FAILED' };
    });
    this.emit('task_update', { stepId, stepStatus: 'FAILED', ...res });
  }

  /** 若 Run 的所有 Step 均终态（COMPLETED/SKIPPED），则终结 Run 与 Task */
  private finalizeRun(d: Db['raw'], runId: string, now = nowIso()): { taskId: string; runId: string; runStatus: string; taskStatus: string } | undefined {
    const run = d.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow;
    if (!run || !['RUNNING', 'RECOVERING'].includes(run.status)) return undefined;
    const steps = d.prepare('SELECT * FROM steps WHERE run_id = ?').all(runId) as StepRow[];
    const pending = steps.some((s) => ['PENDING', 'RUNNING', 'RETRYING'].includes(s.status));
    if (pending) return undefined;
    const anyFailed = steps.some((s) => s.status === 'FAILED');
    const runStatus: RunStatus = anyFailed ? 'FAILED' : 'COMPLETED';
    d.prepare('UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?').run(runStatus, now, anyFailed ? '包含失败的 Step' : null, runId);
    const taskStatus: TaskStatus = anyFailed ? 'FAILED' : 'COMPLETED';
    d.prepare('UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?').run(taskStatus, now, now, run.task_id);
    return { taskId: run.task_id, runId, runStatus, taskStatus };
  }

  /**
   * 崩溃恢复（进程重启时调用）：
   * - rerun：RUNNING 的 Step 重置为 PENDING，Run 回到 RUNNING，等待重新领取；
   * - skip：RUNNING 的 Step 标记 SKIPPED，然后按剩余步骤判定终态；
   * - fail：RUNNING 的 Step 标记 FAILED，Run/Task 置 FAILED。
   */
  async recoverOnBoot(): Promise<RecoveryReport> {
    const report: RecoveryReport = { recovered: [], terminalized: [] };
    const now = nowIso();
    await this.db.write((d) => {
      const stuckRuns = d.prepare("SELECT * FROM runs WHERE status IN ('RUNNING','RECOVERING')").all() as RunRow[];
      for (const run of stuckRuns) {
        const policy = run.recover_policy;
        const runningSteps = d.prepare("SELECT * FROM steps WHERE run_id = ? AND status IN ('RUNNING','RETRYING')").all(run.id) as StepRow[];
        const actions: { id: string; name: string; action: string }[] = [];

        for (const s of runningSteps) {
          if (policy === 'rerun') {
            d.prepare("UPDATE steps SET status = 'PENDING', started_at = NULL, error = '进程崩溃后重跑' WHERE id = ?").run(s.id);
            actions.push({ id: s.id, name: s.name, action: 'reset_pending' });
          } else if (policy === 'skip') {
            d.prepare("UPDATE steps SET status = 'SKIPPED', finished_at = ?, error = '进程崩溃后按策略跳过' WHERE id = ?").run(now, s.id);
            actions.push({ id: s.id, name: s.name, action: 'skipped' });
          } else {
            d.prepare("UPDATE steps SET status = 'FAILED', finished_at = ?, error = '进程崩溃，策略 fail' WHERE id = ?").run(now, s.id);
            actions.push({ id: s.id, name: s.name, action: 'failed' });
          }
        }
        if (policy === 'rerun') {
          d.prepare("UPDATE runs SET status = 'RUNNING' WHERE id = ?").run(run.id);
          d.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE id = ?").run(now, run.task_id);
          report.recovered.push({ runId: run.id, taskId: run.task_id, policy, steps: actions });
        } else if (policy === 'skip') {
          // skip 策略：跳过被中断的步骤与尚未开始的剩余步骤，直接终结本次运行
          const pending = d.prepare("SELECT * FROM steps WHERE run_id = ? AND status = 'PENDING'").all(run.id) as StepRow[];
          for (const s of pending) {
            d.prepare("UPDATE steps SET status = 'SKIPPED', finished_at = ?, error = '按 skip 策略跳过剩余步骤' WHERE id = ?").run(now, s.id);
            actions.push({ id: s.id, name: s.name, action: 'skipped_pending' });
          }
          d.prepare("UPDATE runs SET status = 'RECOVERING' WHERE id = ?").run(run.id);
          const fin = this.finalizeRun(d, run.id, now);
          report.recovered.push({ runId: run.id, taskId: run.task_id, policy, steps: actions });
          if (fin) report.terminalized.push({ runId: run.id, taskStatus: fin.taskStatus as TaskStatus });
        } else {
          d.prepare("UPDATE runs SET status = 'FAILED', error = '进程崩溃，策略 fail', finished_at = ? WHERE id = ?").run(now, run.id);
          d.prepare("UPDATE tasks SET status = 'FAILED', updated_at = ?, completed_at = ? WHERE id = ?").run(now, now, run.task_id);
          report.recovered.push({ runId: run.id, taskId: run.task_id, policy, steps: actions });
          report.terminalized.push({ runId: run.id, taskStatus: 'FAILED' });
        }
      }
      // 修正 Task 状态与 Run 不一致的残留（如崩溃发生在写任务状态前）
      const dangling = d.prepare("SELECT id, task_id FROM runs WHERE status = 'RUNNING'").all() as { id: string; task_id: string }[];
      for (const r of dangling) {
        d.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE id = ? AND status = 'PENDING'").run(now, r.task_id);
      }
    });
    for (const r of report.recovered) {
      this.emit('task_update', { taskId: r.taskId, runId: r.runId, recovered: true, policy: r.policy });
    }
    return report;
  }

  /** 测试辅助：直接读取某任务当前状态 */
  taskStatus(taskId: string): TaskStatus | undefined {
    const row = this.db.read((d) => d.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: TaskStatus } | undefined);
    return row?.status;
  }
}
