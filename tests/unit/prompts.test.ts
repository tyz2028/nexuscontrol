import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/server/db.js';
import { PromptService, PromptValidationError } from '../../src/server/prompts.js';

let dir: string;
let db: Db;
let svc: PromptService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-prompt-'));
  db = new Db(dir);
  svc = new PromptService(db);
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('阶段 2：系统提示词三层继承', () => {
  it('合并顺序固定为 model → account → session，缺失层自动跳过', async () => {
    await svc.setLayer('account', '1', '账户层内容');
    await svc.setLayer('session', 'sess-1', '会话层内容');
    const merged = svc.merge({ userId: 1, sessionId: 'sess-1' });
    expect(merged.text).toBe('账户层内容\n\n会话层内容');
    expect(merged.used.map((u) => u.scope)).toEqual(['account', 'session']);
    expect(merged.warnings).toEqual([]);
  });

  it('三层齐全时 model 在最前，支持 {{CURRENT_DATE}} {{USER_NAME}} {{USER_GROUPS}} 变量', async () => {
    await svc.setLayer('model', 'default', '你是 Nexus 助手，日期 {{CURRENT_DATE}}');
    await svc.setLayer('account', '1', '用户 {{USER_NAME}}，组 {{USER_GROUPS}}');
    await svc.setLayer('session', 's1', '仅本次会话：简洁回答');
    const merged = svc.merge({
      modelId: 'default',
      userId: 1,
      sessionId: 's1',
      variables: { userName: 'alice', userGroups: ['ops', 'dev'], timeZone: 'Asia/Shanghai', now: new Date('2027-01-01T02:00:00Z') },
    });
    expect(merged.text).toBe('你是 Nexus 助手，日期 2027-01-01\n\n用户 alice，组 ops, dev\n\n仅本次会话：简洁回答');
    expect(merged.used.length).toBe(3);
  });

  it('某层缺失不报错，仅使用存在的层', async () => {
    const merged = svc.merge({ modelId: 'none', userId: 42 });
    expect(merged.text).toBe('');
    expect(merged.used).toEqual([]);
    expect(merged.warnings).toEqual([]);
  });

  it('某层内容损坏（超长/含控制字符）时跳过该层并给出 warning，不阻塞合并', async () => {
    await svc.setLayer('model', 'm1', '正常模型层');
    await svc.setLayer('account', '1', '正常账户层');
    // 绕过校验直接写入损坏数据，模拟存储被外部破坏
    db.raw.prepare('UPDATE prompt_layers SET content = ? WHERE scope = ? AND scope_id = ?').run('bad\u0000content', 'account', '1');
    const merged = svc.merge({ modelId: 'm1', userId: 1 });
    expect(merged.text).toBe('正常模型层');
    expect(merged.warnings.length).toBe(1);
    expect(merged.warnings[0]).toContain('account');

    db.raw.prepare('INSERT INTO prompt_layers (id, scope, scope_id, content, updated_at) VALUES (?, ?, ?, ?, ?)').run('big', 'session', 's-big', 'x'.repeat(40 * 1024), new Date().toISOString());
    const merged2 = svc.merge({ modelId: 'm1', userId: 1, sessionId: 's-big' });
    expect(merged2.warnings.some((w) => w.includes('32KB'))).toBe(true);
  });

  it('写入非法内容被校验拒绝', async () => {
    await expect(svc.setLayer('model', 'default', 'x'.repeat(40 * 1024))).rejects.toThrow(PromptValidationError);
    await expect(svc.setLayer('model', 'default', 'bad\u0000')).rejects.toThrow(PromptValidationError);
  });

  it('同一层重复写入覆盖旧值', async () => {
    await svc.setLayer('account', '1', 'v1');
    await svc.setLayer('account', '1', 'v2');
    expect(svc.merge({ userId: 1 }).text).toBe('v2');
    expect(svc.layers().length).toBe(1);
  });
});
