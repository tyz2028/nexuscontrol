import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Db } from '../../src/server/db.js';
import { EventBus } from '../../src/server/events.js';
import { TaskService, canTransition, assertTransition } from '../../src/server/state.js';

let dir: string;
let db: Db;
let bus: EventBus;
let tasks: TaskService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-state-'));
  db = new Db(dir);
  bus = new EventBus();
  tasks = new TaskService(db, bus);
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('阶段 1b：Task/Run/Step 状态机', () => {
  it('状态迁移表拒绝非法迁移', () => {
    expect(canTransition('task', 'PENDING', 'RUNNING')).toBe(true);
    expect(canTransition('task', 'COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('step', 'PENDING', 'COMPLETED')).toBe(false);
    expect(() => assertTransition('run', 'COMPLETED', 'RUNNING')).toThrow(/非法状态迁移/);
  });

  it('创建任务带幂等键：重复创建返回同一任务', async () => {
    const a = await tasks.createTask({ title: 't1', idempotencyKey: 'idem-1', steps: [{ name: 'plan' }, { name: 'code' }] });
    const b = await tasks.createTask({ title: 't1-again', idempotencyKey: 'idem-1', steps: [{ name: 'plan' }] });
    expect(b.task.id).toBe(a.task.id);
    expect(b.steps.length).toBe(2);
  });

  it('Step 级幂等键唯一：重复领取同一 Step 失败', async () => {
    const bundle = await tasks.createTask({ title: 't', steps: [{ name: 'a' }] });
    await tasks.startRun(bundle.run.id);
    await tasks.claimStep(bundle.steps[0].id);
    // 状态机层面 RUNNING → RUNNING 非法
    await expect(tasks.claimStep(bundle.steps[0].id)).rejects.toThrow(/非法状态迁移/);
    const step = tasks.listSteps(bundle.run.id)[0];
    expect(step.attempts).toBe(1);
  });

  it('全部 Step 完成 → Run/Task 进入 COMPLETED；任一失败 → FAILED', async () => {
    const ok = await tasks.createTask({ title: 'ok', steps: [{ name: 'a' }, { name: 'b' }] });
    await tasks.startRun(ok.run.id);
    for (const s of ok.steps) {
      await tasks.claimStep(s.id);
      await tasks.completeStep(s.id, { done: true });
    }
    expect(tasks.taskStatus(ok.task.id)).toBe('COMPLETED');
    expect(tasks.getTaskDetail(ok.task.id)?.run.status).toBe('COMPLETED');

    const bad = await tasks.createTask({ title: 'bad', steps: [{ name: 'a' }, { name: 'b' }] });
    await tasks.startRun(bad.run.id);
    await tasks.claimStep(bad.steps[0].id);
    await tasks.failStep(bad.steps[0].id, 'boom');
    expect(tasks.taskStatus(bad.task.id)).toBe('FAILED');
    expect(tasks.getTaskDetail(bad.task.id)?.run.status).toBe('FAILED');
  });

  it('跳过全部 Step 也视为 Run 完成', async () => {
    const b = await tasks.createTask({ title: 'skip', steps: [{ name: 'a' }] });
    await tasks.startRun(b.run.id);
    await tasks.skipStep(b.steps[0].id, '不需要');
    expect(tasks.taskStatus(b.task.id)).toBe('COMPLETED');
  });

  it('崩溃恢复：rerun 策略把 RUNNING Step 重置为 PENDING 并可继续', async () => {
    const b = await tasks.createTask({ title: 'rerun', recoverPolicy: 'rerun', steps: [{ name: 'a' }, { name: 'b' }] });
    await tasks.startRun(b.run.id);
    await tasks.claimStep(b.steps[0].id);
    await tasks.completeStep(b.steps[0].id, { ok: 1 });
    await tasks.claimStep(b.steps[1].id); // 这一步执行中崩溃

    // 模拟进程重启：新 TaskService 读同一库
    const tasks2 = new TaskService(db, new EventBus());
    const report = await tasks2.recoverOnBoot();
    expect(report.recovered.length).toBe(1);
    expect(report.recovered[0].policy).toBe('rerun');
    expect(report.recovered[0].steps[0].action).toBe('reset_pending');
    const detail = tasks2.getTaskDetail(b.task.id)!;
    expect(detail.task.status).toBe('RUNNING');
    expect(detail.steps[0].status).toBe('COMPLETED');
    expect(detail.steps[1].status).toBe('PENDING');
    expect(detail.steps[1].attempts).toBe(1);

    // 继续执行剩余步骤
    await tasks2.claimStep(detail.steps[1].id);
    await tasks2.completeStep(detail.steps[1].id, { resumed: true });
    expect(tasks2.taskStatus(b.task.id)).toBe('COMPLETED');
  });

  it('崩溃恢复：skip 策略跳过中断 Step 并终结任务', async () => {
    const b = await tasks.createTask({ title: 'skip-policy', recoverPolicy: 'skip', steps: [{ name: 'a' }, { name: 'b' }] });
    await tasks.startRun(b.run.id);
    await tasks.claimStep(b.steps[0].id);
    const report = await tasks.recoverOnBoot();
    expect(report.recovered[0].steps[0].action).toBe('skipped');
    expect(tasks.taskStatus(b.task.id)).toBe('COMPLETED');
    expect(tasks.getTaskDetail(b.task.id)!.steps[0].status).toBe('SKIPPED');
  });

  it('崩溃恢复：fail 策略将任务置为 FAILED', async () => {
    const b = await tasks.createTask({ title: 'fail-policy', recoverPolicy: 'fail', steps: [{ name: 'a' }] });
    await tasks.startRun(b.run.id);
    await tasks.claimStep(b.steps[0].id);
    await tasks.recoverOnBoot();
    expect(tasks.taskStatus(b.task.id)).toBe('FAILED');
    expect(tasks.getTaskDetail(b.task.id)!.run.status).toBe('FAILED');
  });

  it('崩溃注入：Step 执行中 SIGKILL 后重启，状态机可恢复（真实子进程）', () => {
    const dataDir = path.join(dir, 'crash');
    const script = path.join(dir, 'crash-worker.mts');
    fs.writeFileSync(
      script,
      `
import { Db } from ${JSON.stringify(path.resolve('src/server/db.ts'))};
import { EventBus } from ${JSON.stringify(path.resolve('src/server/events.ts'))};
import { TaskService } from ${JSON.stringify(path.resolve('src/server/state.ts'))};
const db = new Db(${JSON.stringify(dataDir)});
const bus = new EventBus();
const tasks = new TaskService(db, bus);
const b = await tasks.createTask({ title: 'crash-me', recoverPolicy: 'rerun', steps: [{ name: 'collect' }, { name: 'analyze' }] });
await tasks.startRun(b.run.id);
await tasks.claimStep(b.steps[0].id);
console.log(JSON.stringify({ taskId: b.task.id, stepId: b.steps[0].id }));
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50);
`,
    );
    const res = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 30000 });
    expect(res.signal).toBe('SIGKILL');
    const taskId = JSON.parse(res.stdout.trim().split('\n').pop()!).taskId;

    // 重启后：新连接打开同一数据目录，恢复状态机
    const db2 = new Db(dataDir);
    const tasks2 = new TaskService(db2, new EventBus());
    return tasks2.recoverOnBoot().then(async (report) => {
      expect(report.recovered.length).toBe(1);
      expect(report.recovered[0].taskId).toBe(taskId);
      const detail = tasks2.getTaskDetail(taskId)!;
      expect(detail.task.status).toBe('RUNNING');
      expect(detail.steps[0].status).toBe('PENDING');
      expect(detail.steps[0].error).toContain('重跑');
      await db2.close();
    });
  });
});
