import { Db } from './db.js';
import { ModelGateway, ProviderRow } from './gateway.js';
import { OctopusService } from './octopus.js';

export interface ManualQuota {
  total?: number;
  usedOffset?: number;
  unit?: string;
  label?: string;
}

export class QuotaPoolService {
  private cache: { at: number; data: unknown } | null = null;

  constructor(
    private readonly db: Db,
    private readonly gateway: ModelGateway,
    private readonly octopus: OctopusService,
  ) {}

  manualMap(): Record<string, ManualQuota> {
    try {
      return JSON.parse(this.db.get('quota_manual') ?? '{}');
    } catch {
      return {};
    }
  }

  async setManual(providerId: string, cfg: ManualQuota): Promise<void> {
    if (!this.gateway.getProvider(providerId)) throw new Error('供应商不存在');
    const map = this.manualMap();
    const clean: ManualQuota = {};
    if (cfg.total !== undefined && cfg.total !== null && Number(cfg.total) >= 0) clean.total = Number(cfg.total);
    if (cfg.usedOffset !== undefined && cfg.usedOffset !== null && Number(cfg.usedOffset) >= 0) clean.usedOffset = Number(cfg.usedOffset);
    if (cfg.unit) clean.unit = String(cfg.unit).slice(0, 16);
    if (cfg.label) clean.label = String(cfg.label).slice(0, 40);
    if (clean.total === undefined && clean.usedOffset === undefined) delete map[providerId];
    else map[providerId] = clean;
    await this.db.set('quota_manual', JSON.stringify(map));
    this.cache = null;
  }

  private localUsage(): Map<string, { promptTokens: number; completionTokens: number; totalTokens: number; costUsd: number }> {
    const rows = this.db.read(
      (d) =>
        d
          .prepare(
            `SELECT provider_id, SUM(prompt_tokens) AS p, SUM(completion_tokens) AS c, SUM(prompt_tokens + completion_tokens) AS t, SUM(cost_usd) AS cost
             FROM usage_records GROUP BY provider_id`,
          )
          .all() as { provider_id: string; p: number; c: number; t: number; cost: number }[],
    );
    const out = new Map<string, { promptTokens: number; completionTokens: number; totalTokens: number; costUsd: number }>();
    for (const r of rows) {
      if (r.provider_id) out.set(r.provider_id, { promptTokens: r.p ?? 0, completionTokens: r.c ?? 0, totalTokens: r.t ?? 0, costUsd: r.cost ?? 0 });
    }
    return out;
  }

  private async probeProviderQuota(p: ProviderRow, apiKey: string | undefined, unitTokenCount: number): Promise<Partial<{ remote: unknown; remaining: number; total: number; used: number; unit: string; source: string }>> {
    const origin = (() => {
      try {
        return new URL(p.base_url).origin;
      } catch {
        return p.base_url;
      }
    })();
    const get = async (url: string, headers: Record<string, string> = {}) => {
      const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(7000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    try {
      if (p.base_url.includes('api.deepseek.com')) {
        const j: any = await get(`${origin}/user/balance`, { authorization: `Bearer ${apiKey ?? ''}` });
        const b = j.balance_infos?.[0];
        if (b) {
          return {
            remaining: Number(b.total_balance),
            total: Number(b.granted_balance) + Number(b.topped_up_balance),
            unit: b.currency || 'CNY',
            source: 'deepseek.balance',
            remote: { granted: Number(b.granted_balance), toppedUp: Number(b.topped_up_balance) },
          };
        }
      }
      if (p.base_url.includes('api.moonshot.cn')) {
        const j: any = await get(`${p.base_url.replace(/\/+$/, '')}/users/me/balance`, { authorization: `Bearer ${apiKey ?? ''}` });
        const d = j.data ?? j;
        const avail = Number(d.available_balance);
        if (Number.isFinite(avail)) return { remaining: avail, unit: 'CNY', source: 'moonshot.balance' };
      }
      if (p.base_url.includes('openrouter.ai')) {
        const j: any = await get('https://openrouter.ai/api/v1/credits', { authorization: `Bearer ${apiKey ?? ''}` });
        const d = j.data ?? j;
        if (typeof d.total_credits === 'number' || typeof d.total_usage === 'number') {
          const total = Number(d.total_credits ?? 0);
          const used = Number(d.total_usage ?? 0);
          return { remaining: Math.max(0, total - used), total, used, unit: 'USD', source: 'openrouter.credits' };
        }
      }
      if (p.base_url.includes('siliconflow')) {
        const j: any = await get(`${origin}/v1/user/info`, { authorization: `Bearer ${apiKey ?? ''}` });
        const bal = Number(j.data?.balance ?? j.data?.balanceYuan);
        if (Number.isFinite(bal)) return { remaining: bal, unit: 'CNY', source: 'siliconflow.balance' };
      }
      if (p.base_url.includes('/v1/ai/') && this.octopus.status().connected) {
        const b = await this.octopus.billing();
        return {
          remaining: Number(b.summary?.remainingCredits ?? b.summary?.wallet?.availableBalance ?? 0),
          total: Number(b.summary?.totalCredits ?? 0) || undefined,
          unit: 'credits',
          source: 'octopus.credits',
          remote: b.summary,
        };
      }
      void unitTokenCount;
      return {};
    } catch (err) {
      return { source: 'probe_failed', remote: { error: (err as Error).message } };
    }
  }

  async getPool(dek: Buffer, opts: { refresh?: boolean } = {}): Promise<unknown> {
    if (!opts.refresh && this.cache && Date.now() - this.cache.at < 90_000) return this.cache.data;
    const providers = this.db.read((d) => d.prepare('SELECT * FROM providers ORDER BY created_at').all() as ProviderRow[]);
    const manual = this.manualMap();
    const usageMap = this.localUsage();

    const items = await Promise.all(
      providers.map(async (p) => {
        const apiKey = await this.gateway.providerApiKey(p, dek).catch(() => undefined);
        const u = usageMap.get(p.id) ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 };
        const m = manual[p.id];
        const probed = m?.total !== undefined ? {} : await this.probeProviderQuota(p, apiKey, u.totalTokens);
        const usedTotal = (m?.usedOffset ?? 0) + u.totalTokens;
        const manualRemaining = m?.total !== undefined ? Math.max(0, m.total - usedTotal) : undefined;
        const remaining = manualRemaining ?? (probed as any).remaining;
        const total = m?.total ?? (probed as any).total;
        const unit = m?.unit || (probed as any).unit || (total !== undefined ? 'quota' : 'tokens');
        const percent = remaining !== undefined && total && total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 1000) / 10)) : undefined;
        return {
          providerId: p.id,
          name: p.name,
          label: p.label,
          protocol: p.protocol,
          enabled: Boolean(p.enabled),
          models: (() => {
            try {
              return JSON.parse(p.models) as string[];
            } catch {
              return [];
            }
          })(),
          localUsage: u,
          manual: m ?? null,
          remaining,
          total,
          used: probed.used ?? (m ? usedTotal : undefined),
          unit,
          percent,
          source: m?.total !== undefined ? 'manual+local_usage' : (probed as any).source ?? (u.totalTokens > 0 ? 'local_usage' : 'unconfigured'),
          remote: (probed as any).remote ?? null,
          error: (probed as any).source === 'probe_failed' ? (probed as any).remote?.error : undefined,
        };
      }),
    );

    let octopusBilling: unknown = null;
    if (this.octopus.status().connected) {
      octopusBilling = await this.octopus.billing().catch((e) => ({ error: (e as Error).message }));
    }

    const totals = items.reduce(
      (acc, it) => {
        acc.localTokens += it.localUsage.totalTokens;
        acc.localCostUsd = Math.round((acc.localCostUsd + it.localUsage.costUsd) * 10000) / 10000;
        if (it.remaining !== undefined && (it.unit === 'USD' || it.unit === 'CNY' || it.unit === 'credits')) {
          const key = it.unit as 'USD' | 'CNY' | 'credits';
          acc.remainingByUnit[key] = (acc.remainingByUnit[key] ?? 0) + it.remaining;
        }
        return acc;
      },
      { localTokens: 0, localCostUsd: 0, remainingByUnit: {} as Record<string, number> },
    );

    const data = { generatedAt: new Date().toISOString(), providers: items, octopus: octopusBilling, summary: { providerCount: providers.length, ...totals } };
    this.cache = { at: Date.now(), data };
    return data;
  }
}
