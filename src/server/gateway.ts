import { Db } from './db.js';
import { AppConfig } from './config.js';
import { Faults } from './fault.js';
import { KeyManager } from './keys.js';
import { nowIso, uuid } from './util.js';

export type Protocol = 'openai' | 'anthropic' | 'ollama';
export type ThinkingDepth = 'low' | 'medium' | 'high';
export const THINKING_BUDGETS: Record<ThinkingDepth, number> = { low: 1024, medium: 4096, high: 16384 };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ProviderRow {
  id: string;
  name: string;
  label: string;
  protocol: Protocol;
  base_url: string;
  api_key_credential_id: string | null;
  models: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export class GatewayError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'TIMEOUT' | 'UPSTREAM' | 'BAD_REQUEST',
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export interface BuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  protocol: Protocol;
}

/** 协议翻译核心：统一 ChatMessage → 各协议请求体 */
export function buildProviderRequest(
  protocol: Protocol,
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  messages: ChatMessage[],
  opts: { thinkingDepth?: ThinkingDepth; thinkingMode?: boolean; thinkingBudget?: number; maxTokens?: number } = {},
): BuiltRequest {
  const base = baseUrl.replace(/\/$/, '');
  const depth = opts.thinkingDepth ?? 'medium';
  if (protocol === 'anthropic') {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system');
    const body: Record<string, unknown> = {
      model,
      max_tokens: opts.maxTokens ?? 4096,
      messages: rest.map((m) => ({ role: m.role, content: m.content })),
    };
    if (system) body.system = system;
    if (opts.thinkingMode !== false) body.thinking = { type: 'enabled', budget_tokens: opts.thinkingBudget ?? THINKING_BUDGETS[depth] };
    return {
      url: `${base}/v1/messages`,
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey ?? '', 'anthropic-version': '2023-06-01' },
      body,
      protocol,
    };
  }
  if (protocol === 'ollama') {
    const body: Record<string, unknown> = { model, messages, stream: false };
    if (opts.thinkingMode !== false) body.think = depth !== 'low';
    return { url: `${base}/api/chat`, headers: { 'content-type': 'application/json' }, body, protocol };
  }
  // openai-compatible（DeepSeek、Ollama OpenAI 兼容层、各类代理）
  const body: Record<string, unknown> = { model, messages, stream: false, max_tokens: opts.maxTokens ?? 4096 };
  if (opts.thinkingMode !== false) body.reasoning_effort = depth;
  return {
    url: `${base}/chat/completions`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey ?? ''}` },
    body,
    protocol,
  };
}

/** 统一解析各协议响应为 {content, promptTokens, completionTokens, cachedTokens} */
export function parseProviderResponse(protocol: Protocol, json: unknown): { content: string; promptTokens: number; completionTokens: number; cachedTokens: number } {
  const data = json as Record<string, any>;
  if (protocol === 'anthropic') {
    const content = Array.isArray(data.content) ? data.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') : '';
    return {
      content,
      promptTokens: data.usage?.input_tokens ?? 0,
      completionTokens: data.usage?.output_tokens ?? 0,
      cachedTokens: data.usage?.cache_read_input_tokens ?? 0,
    };
  }
  if (protocol === 'ollama') {
    return {
      content: data.message?.content ?? '',
      promptTokens: data.prompt_eval_count ?? 0,
      completionTokens: data.eval_count ?? 0,
      cachedTokens: 0,
    };
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  return {
    content: choice?.message?.content ?? choice?.message?.reasoning_content ?? '',
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
    cachedTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

export interface ModelRoute {
  id: string;
  match_kind: 'task' | 'role' | 'default';
  match_value: string;
  provider_id: string;
  model: string;
  priority: number;
}

export interface ChatResult {
  content: string;
  providerId: string;
  providerLabel: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number; cachedTokens: number };
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class ModelGateway {
  private tokenResolver?: (provider: ProviderRow) => Promise<string | undefined>;

  setTokenResolver(fn: (provider: ProviderRow) => Promise<string | undefined>): void {
    this.tokenResolver = fn;
  }
  private fetchImpl: FetchLike;

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly faults: Faults,
    private readonly keys: KeyManager,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  listProviders(): Omit<ProviderRow, 'api_key_credential_id'>[] {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM providers ORDER BY created_at').all() as ProviderRow[]);
    return rows.map(({ api_key_credential_id: _drop, ...rest }) => rest); // 不外泄凭证引用之外的任何密钥信息
  }

  getProvider(id: string): ProviderRow | undefined {
    return this.db.read((d) => d.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined);
  }

  async addProvider(
    input: { name: string; label: string; protocol: Protocol; baseUrl: string; models: string[]; apiKey?: string },
    dek: Buffer,
    keyVersion: number,
  ): Promise<ProviderRow> {
    if (!['openai', 'anthropic', 'ollama'].includes(input.protocol)) throw new GatewayError('BAD_REQUEST', '不支持的协议');
    let credId: string | null = null;
    if (input.apiKey) {
      credId = await this.keys.saveCredential(dek, keyVersion, {
        name: `provider:${input.name}`,
        kind: 'api_key',
        provider: input.name,
        secret: input.apiKey,
      });
    }
    const id = uuid('prov');
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO providers (id, name, label, protocol, base_url, api_key_credential_id, models, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(id, input.name, input.label, input.protocol, input.baseUrl, credId, JSON.stringify(input.models), now, now),
    );
    return this.getProvider(id)!;
  }

  async setRoutes(routes: { matchKind: ModelRoute['match_kind']; matchValue: string; providerId: string; model: string; priority?: number }[]): Promise<void> {
    const now = nowIso();
    await this.db.write((d) => {
      d.prepare('DELETE FROM model_routes').run();
      const stmt = d.prepare('INSERT INTO model_routes (id, match_kind, match_value, provider_id, model, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const r of routes) stmt.run(uuid('route'), r.matchKind, r.matchValue, r.providerId, r.model, r.priority ?? 100, now);
    });
  }

  async providerApiKey(provider: ProviderRow, dek: Buffer): Promise<string | undefined> {
    let key: string | undefined;
    if (provider.api_key_credential_id) key = await this.keys.readCredential(dek, provider.api_key_credential_id);
    if (this.tokenResolver) {
      const dyn = await this.tokenResolver(provider).catch(() => undefined);
      if (dyn) key = dyn;
    }
    return key;
  }

  /** 从上游拉取可用模型列表并（默认）回写到该供应商 */
  async fetchModels(providerId: string, dek: Buffer): Promise<{ models: string[]; updated: boolean }> {
    const provider = this.getProvider(providerId);
    if (!provider) throw new GatewayError('NOT_FOUND', '供应商不存在');
    const apiKey = await this.providerApiKey(provider, dek);
    const base = provider.base_url.replace(/\/+$/, '');
    let url = `${base}/models`;
    const headers: Record<string, string> = {};
    if (provider.protocol === 'anthropic') {
      url = `${base}/v1/models`;
      headers['x-api-key'] = apiKey ?? '';
      headers['anthropic-version'] = '2023-06-01';
    } else if (provider.protocol === 'ollama') {
      url = base.endsWith('/api') ? `${base}/tags` : `${base}/api/tags`;
    } else if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new GatewayError('UPSTREAM', `拉取模型失败 HTTP ${res.status}`);
    const json: any = await res.json();
    const rawList: any[] = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
    const models = rawList.map((m) => String(m.id ?? m.name ?? m)).filter(Boolean);
    if (!models.length) throw new GatewayError('UPSTREAM', '上游返回空模型列表');
    await this.db.write((d) => {
      d.prepare('UPDATE providers SET models = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(models), nowIso(), provider.id);
    });
    return { models, updated: true };
  }

  async updateProviderMeta(providerId: string, patch: { label?: string; models?: string[]; enabled?: boolean }): Promise<ProviderRow> {
    const cur = this.getProvider(providerId);
    if (!cur) throw new GatewayError('NOT_FOUND', '供应商不存在');
    await this.db.write((d) => {
      d
        .prepare('UPDATE providers SET label = ?, models = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run(
          patch.label ?? cur.label,
          patch.models ? JSON.stringify(patch.models) : cur.models,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
          nowIso(),
          providerId,
        );
    });
    return this.getProvider(providerId)!;
  }

  listRoutes(): ModelRoute[] {
    return this.db.read((d) => d.prepare('SELECT * FROM model_routes ORDER BY priority, created_at').all() as ModelRoute[]);
  }

  /** 模型路由表：按任务类型 / Agent 角色 / 默认优先级分配 */
  resolveRoute(ctx: { taskType?: string; role?: string } = {}): { providerId: string; model: string; matchedBy: string } | undefined {
    const routes = this.listRoutes();
    const pick = (kind: string, value: string) => routes.find((r) => r.match_kind === kind && r.match_value === value);
    if (ctx.taskType) {
      const r = pick('task', ctx.taskType);
      if (r) return { providerId: r.provider_id, model: r.model, matchedBy: `task:${ctx.taskType}` };
    }
    if (ctx.role) {
      const r = pick('role', ctx.role);
      if (r) return { providerId: r.provider_id, model: r.model, matchedBy: `role:${ctx.role}` };
    }
    const d = pick('default', '*');
    return d ? { providerId: d.provider_id, model: d.model, matchedBy: 'default' } : undefined;
  }

  /** 供外部网关/原生协议代理获取供应商真实密钥（含动态 Token 刷新器），不向前端泄露 */
  async resolveApiKey(provider: ProviderRow, dek: Buffer): Promise<string | undefined> {
    let apiKey: string | undefined;
    if (provider.api_key_credential_id) apiKey = await this.keys.readCredential(dek, provider.api_key_credential_id);
    if (this.tokenResolver) {
      const dynamicKey = await this.tokenResolver(provider).catch(() => undefined);
      if (dynamicKey) apiKey = dynamicKey;
    }
    return apiKey;
  }

  async chat(
    req: {
      providerId?: string;
      model?: string;
      messages: ChatMessage[];
      thinkingDepth?: ThinkingDepth;
      thinkingMode?: boolean;
      thinkingBudget?: number;
      project?: string;
      taskId?: string;
      maxTokens?: number;
      routeCtx?: { taskType?: string; role?: string };
    },
    dek: Buffer,
  ): Promise<ChatResult> {
    let providerId = req.providerId;
    let model = req.model;
    if (!providerId || !model) {
      const route = this.resolveRoute(req.routeCtx);
      if (!route) throw new GatewayError('BAD_REQUEST', '未指定供应商/模型，且没有匹配的路由规则');
      providerId = route.providerId;
      model = route.model;
    }
    const provider = this.getProvider(providerId);
    if (!provider || !provider.enabled) throw new GatewayError('NOT_FOUND', `供应商不存在或已停用: ${providerId}`);
    const chosenModel = model || (JSON.parse(provider.models)[0] as string);
    if (!chosenModel) throw new GatewayError('BAD_REQUEST', `供应商 ${provider.name} 未配置可用模型`);

    if (this.faults.has('gateway_timeout')) {
      throw new GatewayError('TIMEOUT', '模型网关超时（故障注入 gateway_timeout），请检查上游连通性或稍后重试');
    }

    let apiKey: string | undefined;
    if (provider.api_key_credential_id) {
      apiKey = await this.keys.readCredential(dek, provider.api_key_credential_id);
    }
    if (this.tokenResolver) {
      const dynamicKey = await this.tokenResolver(provider).catch(() => undefined);
      if (dynamicKey) apiKey = dynamicKey;
    }
    const built = buildProviderRequest(provider.protocol, provider.base_url, apiKey, chosenModel, req.messages, {
      thinkingDepth: req.thinkingDepth,
      thinkingMode: req.thinkingMode,
      thinkingBudget: req.thinkingBudget,
      maxTokens: req.maxTokens,
    });

    let res: Response;
    try {
      res = await this.fetchImpl(built.url, {
        method: 'POST',
        headers: built.headers,
        body: JSON.stringify(built.body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      const msg = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError' ? '上游请求超时' : `上游不可达: ${(err as Error).message}`;
      throw new GatewayError('TIMEOUT', `模型网关失败：${msg}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GatewayError('UPSTREAM', `上游返回 HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
    }
    const json = await res.json();
    const parsed = parseProviderResponse(provider.protocol, json);

    await this.recordUsage({
      providerId: provider.id,
      providerLabel: provider.name,
      model: chosenModel,
      project: req.project ?? 'default',
      taskId: req.taskId,
      ...parsed,
    });

    return { content: parsed.content, providerId: provider.id, providerLabel: provider.name, model: chosenModel, usage: { promptTokens: parsed.promptTokens, completionTokens: parsed.completionTokens, cachedTokens: parsed.cachedTokens } };
  }

  async recordUsage(u: { providerId?: string; providerLabel?: string; model?: string; project?: string; taskId?: string; promptTokens: number; completionTokens: number; cachedTokens: number; costUsd?: number }): Promise<void> {
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO usage_records (id, ts, provider_id, provider_label, model, project, task_id, prompt_tokens, completion_tokens, cached_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(uuid('usage'), nowIso(), u.providerId ?? null, u.providerLabel ?? null, u.model ?? null, u.project ?? null, u.taskId ?? null, u.promptTokens, u.completionTokens, u.cachedTokens, u.costUsd ?? 0),
    );
  }

  /** 用量聚合：按模型 / 项目 */
  usageSummary(): {
    total: { promptTokens: number; completionTokens: number; cachedTokens: number; costUsd: number; requests: number };
    byModel: { model: string; promptTokens: number; completionTokens: number; cachedTokens: number; requests: number }[];
    byProject: { project: string; promptTokens: number; completionTokens: number; requests: number }[];
    cacheHitRate: number;
  } {
    const rows = this.db.read((d) =>
      d
        .prepare(
          `SELECT coalesce(model,'unknown') model, coalesce(project,'default') project,
                  count(*) requests, sum(prompt_tokens) p, sum(completion_tokens) c, sum(cached_tokens) cached, sum(cost_usd) cost
           FROM usage_records GROUP BY model, project`,
        )
        .all() as { model: string; project: string; requests: number; p: number; c: number; cached: number; cost: number }[],
    );
    const total = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0, requests: 0 };
    const modelMap = new Map<string, { model: string; promptTokens: number; completionTokens: number; cachedTokens: number; requests: number }>();
    const projectMap = new Map<string, { project: string; promptTokens: number; completionTokens: number; requests: number }>();
    for (const r of rows) {
      total.promptTokens += r.p;
      total.completionTokens += r.c;
      total.cachedTokens += r.cached;
      total.costUsd += r.cost;
      total.requests += r.requests;
      const m = modelMap.get(r.model) ?? { model: r.model, promptTokens: 0, completionTokens: 0, cachedTokens: 0, requests: 0 };
      m.promptTokens += r.p;
      m.completionTokens += r.c;
      m.cachedTokens += r.cached;
      m.requests += r.requests;
      modelMap.set(r.model, m);
      const p = projectMap.get(r.project) ?? { project: r.project, promptTokens: 0, completionTokens: 0, requests: 0 };
      p.promptTokens += r.p;
      p.completionTokens += r.c;
      p.requests += r.requests;
      projectMap.set(r.project, p);
    }
    return {
      total,
      byModel: [...modelMap.values()].sort((a, b) => b.promptTokens - a.promptTokens),
      byProject: [...projectMap.values()].sort((a, b) => b.promptTokens - a.promptTokens),
      cacheHitRate: total.promptTokens ? total.cachedTokens / total.promptTokens : 0,
    };
  }
}
