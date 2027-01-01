import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/server/db.js';
import { PermissionService } from '../../src/server/permissions.js';

let dir: string;
let db: Db;
let perm: PermissionService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-perm-'));
  db = new Db(dir);
  perm = new PermissionService(db);
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('阶段 8：三维权限矩阵（Agent × 提供商 × 能力）', () => {
  it('默认拒绝：无规则时任何能力都不允许', () => {
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'thinking_depth', value: 'low' }).allowed).toBe(false);
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'budget_usd', value: 0 }).allowed).toBe(false);
    expect(perm.check({ agent: 'coder', capability: 'external_services', value: 'github' }).allowed).toBe(false);
  });

  it('规则按 Agent 生效，精确提供商规则优先于通配规则', async () => {
    await perm.setRule('coder', null, { thinking_depth: ['low', 'medium'], external_services: ['github'], budget_usd: 5 });
    await perm.setRule('coder', 'p1', { thinking_depth: ['low'], budget_usd: 1 });
    expect(perm.check({ agent: 'coder', providerId: 'p2', capability: 'thinking_depth', value: 'medium' }).allowed).toBe(true);
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'thinking_depth', value: 'medium' }).allowed).toBe(false);
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'thinking_depth', value: 'low' }).allowed).toBe(true);
    expect(perm.check({ agent: 'reviewer', providerId: 'p1', capability: 'thinking_depth', value: 'low' }).allowed).toBe(false);
  });

  it('思考深度 / 外部服务 / 预算三项能力分别校验', async () => {
    await perm.setRule('planner', null, { thinking_depth: ['high'], external_services: ['*'], budget_usd: 2.5 });
    expect(perm.check({ agent: 'planner', providerId: 'p', capability: 'thinking_depth', value: 'high' }).allowed).toBe(true);
    expect(perm.check({ agent: 'planner', providerId: 'p', capability: 'thinking_depth', value: 'low' }).allowed).toBe(false);
    expect(perm.check({ agent: 'planner', providerId: 'p', capability: 'external_services', value: 'anything' }).allowed).toBe(true);
    expect(perm.check({ agent: 'planner', providerId: 'p', capability: 'budget_usd', value: 2.5 }).allowed).toBe(true);
    expect(perm.check({ agent: 'planner', providerId: 'p', capability: 'budget_usd', value: 2.51 }).allowed).toBe(false);
  });

  it('assert 失败抛出带 403 标记的错误', async () => {
    await perm.setRule('coder', null, { thinking_depth: ['low'] });
    expect(() => perm.assert({ agent: 'coder', providerId: 'p', capability: 'thinking_depth', value: 'low' })).not.toThrow();
    try {
      perm.assert({ agent: 'coder', providerId: 'p', capability: 'thinking_depth', value: 'high' });
      throw new Error('should not reach');
    } catch (err: any) {
      expect(err.status).toBe(403);
      expect(err.message).toContain('不允许思考深度');
    }
  });

  it('覆盖同一 (agent, provider) 规则只保留最新 caps', async () => {
    await perm.setRule('coder', 'p1', { thinking_depth: ['low'] });
    await perm.setRule('coder', 'p1', { thinking_depth: ['high'] });
    expect(perm.list().filter((r) => r.agent === 'coder' && r.provider_id === 'p1').length).toBe(1);
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'thinking_depth', value: 'low' }).allowed).toBe(false);
    expect(perm.check({ agent: 'coder', providerId: 'p1', capability: 'thinking_depth', value: 'high' }).allowed).toBe(true);
  });
});
