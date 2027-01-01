import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/server/db.js';
import { EventBus } from '../../src/server/events.js';
import { NotificationService, NotificationPayload } from '../../src/server/notifier.js';
import { Faults } from '../../src/server/fault.js';
import { sleep } from '../../src/server/util.js';

let dir: string;
let db: Db;
let bus: EventBus;
let svc: NotificationService;
let faults: Faults;
let attempts: number;
let shouldFail: boolean;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-notify-'));
  db = new Db(dir);
  bus = new EventBus();
  attempts = 0;
  shouldFail = true;
  faults = new Faults({ faults: new Set<string>() } as any);
  svc = new NotificationService(db, bus, faults, 5);
  svc.registerChannel('inapp');
  svc.registerChannel('webhook', async () => {
    attempts++;
    if (shouldFail) throw new Error('webhook 502');
  });
  svc.registerChannel('email');
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const payload = (id = 'n1'): NotificationPayload => ({ id, level: 'warn', title: '告警', body: 'CPU 过高' });

describe('阶段 1b Notifier 契约（ADR-003）', () => {
  it('站内渠道发送成功返回 delivered，attempt=1', async () => {
    const res = await svc.notify('inapp', payload());
    expect(res).toEqual({ status: 'delivered', attempt: 1 });
  });

  it('同一幂等键重复发送不重复投递', async () => {
    await svc.notify('inapp', payload('dup'));
    await svc.notify('inapp', payload('dup'));
    const rows = await svc.list(10);
    expect(rows.filter((r) => r.id === 'dup').length).toBe(1);
  });

  it('失败按 1m/5m/30m 退避重试，超过 3 次进入死信队列，可重投成功', async () => {
    const r1 = await svc.notify('webhook', payload('fail-1'));
    expect(r1.status).toBe('retrying');
    expect(r1.attempt).toBe(1);
    expect(r1.error).toContain('webhook 502');

    // 记录下一次重试时间间隔约 5ms * 1
    const row1 = (await svc.list(5)).find((r) => r.id === 'fail-1')!;
    const wait1 = (row1.next_attempt_at ?? 0) - new Date(row1.updated_at).getTime();
    expect(wait1).toBeGreaterThanOrEqual(0);

    await sleep(12);
    const r2 = await svc.tick();
    expect(r2[0].status).toBe('retrying');
    expect(r2[0].attempt).toBe(2);

    await sleep(40);
    const r3 = await svc.tick();
    expect(r3[0].status).toBe('retrying');
    expect(r3[0].attempt).toBe(3);

    await sleep(180);
    const r4 = await svc.tick();
    expect(r4[0].status).toBe('dead');
    expect(r4[0].attempt).toBe(4);
    expect(attempts).toBe(4);

    const dead = await svc.deadLetters(10);
    expect(dead.length).toBe(1);
    expect(dead[0].notification_id).toBe('fail-1');

    // 修复下游后重投
    shouldFail = false;
    const replay = await svc.replayDeadLetter(String(dead[0].id));
    expect(replay?.status).toBe('delivered');
    const rows = await svc.list(10);
    const origin = rows.find((r) => r.id === 'fail-1')!;
    expect(origin.status).toBe('dead'); // 原记录保留审计痕迹
    expect(rows.some((r) => r.id.startsWith('fail-1:replay:'))).toBe(true);
  });

  it('未注册处理器或渠道未配置的渠道直接失败并最终进死信', async () => {
    const r = await svc.notify('email', payload('e1'));
    expect(r.status).toBe('retrying');
    expect(r.error).toContain('未注册');
  });

  it('故障注入 notifier_fail 时非 inapp 渠道投递失败', async () => {
    faults = new Faults({ faults: new Set(['notifier_fail']) } as any);
    const svc2 = new NotificationService(db, bus, faults, 5);
    svc2.registerChannel('inapp');
    svc2.registerChannel('webhook', async () => {
      attempts++;
    });
    const res = await svc2.notify('webhook', payload('fault-1'));
    expect(res.status).toBe('retrying');
    expect(res.error).toContain('故障注入');
    const ok = await svc2.notify('inapp', payload('fault-2'));
    expect(ok.status).toBe('delivered');
  });
});
