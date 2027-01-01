import { Db } from './db.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';
import type { ThinkingDepth } from './gateway.js';

export type Capability = 'thinking_depth' | 'external_services' | 'budget_usd';

export interface Caps {
  thinking_depth?: ThinkingDepth[];
  external_services?: string[];
  budget_usd?: number;
}

export interface PermissionRule {
  id: string;
  agent: string;
  provider_id: string | null;
  caps: Caps;
}

export class PermissionError extends Error {
  readonly status = 403;
  constructor(
    public readonly agent: string,
    public readonly capability: string,
    public readonly providerId: string | null,
    reason: string,
  ) {
    super(reason);
    this.name = 'PermissionError';
  }
}

/**
 * 三维权限矩阵 Agent × 模型提供商 × 能力（思考深度 / 外部服务 / 预算）。
 * 默认拒绝：没有匹配规则或能力未声明 → 403。
 */
export class PermissionService {
  constructor(private readonly db: Db) {}

  list(): PermissionRule[] {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM permission_rules ORDER BY agent, provider_id').all() as { id: string; agent: string; provider_id: string | null; caps: string }[]);
    return rows.map((r) => ({ ...r, caps: parseJson<Caps>(r.caps, {}) }));
  }

  async setRule(agent: string, providerId: string | null, caps: Caps): Promise<PermissionRule> {
    const id = uuid('perm');
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO permission_rules (id, agent, provider_id, caps) VALUES (?, ?, ?, ?)
           ON CONFLICT(agent, provider_id) DO UPDATE SET caps = excluded.caps`,
        )
        .run(id, agent, providerId, safeJson(caps)),
    );
    const row = this.db.read((d) => d.prepare('SELECT * FROM permission_rules WHERE agent = ? AND provider_id IS ?').get(agent, providerId) as { id: string; agent: string; provider_id: string | null; caps: string });
    return { ...row, caps: parseJson<Caps>(row.caps, {}) };
  }

  async deleteRule(id: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM permission_rules WHERE id = ?').run(id));
  }

  private findRule(agent: string, providerId: string | null): PermissionRule | undefined {
    const rules = this.list().filter((r) => r.agent === agent);
    // 精确 provider 规则优先于通配（provider_id IS NULL）
    return rules.find((r) => r.provider_id === providerId) ?? rules.find((r) => r.provider_id === null);
  }

  check(input: { agent: string; providerId?: string | null; capability: Capability; value?: string | number }): { allowed: boolean; reason: string } {
    const providerId = input.providerId ?? null;
    const rule = this.findRule(input.agent, providerId);
    if (!rule) return { allowed: false, reason: `Agent ${input.agent} 未声明任何权限规则（默认拒绝）` };
    const caps = rule.caps ?? {};
    switch (input.capability) {
      case 'thinking_depth': {
        const allowed = caps.thinking_depth ?? [];
        return allowed.includes(input.value as ThinkingDepth)
          ? { allowed: true, reason: 'ok' }
          : { allowed: false, reason: `Agent ${input.agent} 不允许思考深度 ${String(input.value)}` };
      }
      case 'external_services': {
        const allowed = caps.external_services ?? [];
        const ok = allowed.includes('*') || allowed.includes(String(input.value));
        return ok ? { allowed: true, reason: 'ok' } : { allowed: false, reason: `Agent ${input.agent} 未获授权访问外部服务 ${String(input.value)}` };
      }
      case 'budget_usd': {
        const max = caps.budget_usd;
        if (typeof max !== 'number') return { allowed: false, reason: `Agent ${input.agent} 未声明预算上限` };
        return Number(input.value ?? 0) <= max ? { allowed: true, reason: 'ok' } : { allowed: false, reason: `超出 Agent ${input.agent} 预算上限 $${max}` };
      }
      default:
        return { allowed: false, reason: '未知能力' };
    }
  }

  assert(input: { agent: string; providerId?: string | null; capability: Capability; value?: string | number }): void {
    const res = this.check(input);
    if (!res.allowed) throw new PermissionError(input.agent, input.capability, input.providerId ?? null, res.reason);
  }
}

export { nowIso };
