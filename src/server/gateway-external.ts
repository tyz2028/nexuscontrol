import crypto from 'node:crypto';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { ModelGateway, GatewayError, ProviderRow, ThinkingDepth } from './gateway.js';
import { AuthService } from './auth.js';
import { HttpError, Ctx } from './http.js';
import { nowIso, uuid } from './util.js';

interface StoredKey {
  id: string;
  label: string;
  hash: string;
  prefix: string;
  createdAt: string;
  revokedAt?: string | null;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export class ExternalGateway {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly gateway: ModelGateway,
    private readonly auth: AuthService,
    private readonly getAdminVault: () => { userId: number; dek: Buffer } | undefined,
  ) {}

  private listStored(): StoredKey[] {
    try {
      return JSON.parse(this.db.get('gateway_api_keys') ?? '[]');
    } catch {
      return [];
    }
  }

  private async saveStored(list: StoredKey[]): Promise<void> {
    await this.db.set('gateway_api_keys', JSON.stringify(list));
  }

  listKeys() {
    return this.listStored().map(({ id, label, prefix, createdAt, revokedAt }) => ({ id, label, prefix, createdAt, revokedAt: revokedAt ?? null }));
  }

  async createKey(label?: string) {
    const token = `nxg_${crypto.randomBytes(24).toString('hex')}`;
    const row: StoredKey = {
      id: uuid('gk'),
      label: (label || '默认接入密钥').slice(0, 60),
      hash: sha256(token),
      prefix: token.slice(0, 12),
      createdAt: nowIso(),
      revokedAt: null,
    };
    const all = this.listStored();
    all.push(row);
    await this.saveStored(all);
    return { id: row.id, label: row.label, prefix: row.prefix, token };
  }

  async revokeKey(id: string) {
    const all = this.listStored();
    const row = all.find((k) => k.id === id);
    if (!row) throw new HttpError(404, 'NOT_FOUND', '密钥不存在');
    row.revokedAt = nowIso();
    await this.saveStored(all);
  }

  verifyToken(token: string | undefined): boolean {
    if (!token) return false;
    if (this.cfg.gatewayApiKey && token === this.cfg.gatewayApiKey) return true;
    const h = sha256(token);
    const now = Date.now();
    for (const k of this.listStored()) {
      if (!k.revokedAt && k.hash === h) return true;
    }
    // 同时允许用登录会话 token 作为 Bearer（便于脚本与客户端直接调用）
    const session = this.auth.validate(token);
    void now;
    return Boolean(session);
  }

  private ensureAuth(ctx: Ctx): void {
    const bearer = String(ctx.req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const xKey = String(ctx.req.headers['x-api-key'] ?? '').trim();
    const cookieHeader = String(ctx.req.headers.cookie ?? '');
    const cookieToken = cookieHeader
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('nexus_session='))
      ?.slice('nexus_session='.length);
    if (this.verifyToken(bearer) || this.verifyToken(xKey) || this.verifyToken(cookieToken)) return;
    throw new HttpError(401, 'INVALID_GATEWAY_KEY', '网关密钥无效或缺失：请在 Authorization: Bearer <nxg_...> 或 x-api-key 中携带控制台生成的网关密钥');
  }

  private adminDek(): Buffer {
    const v = this.getAdminVault();
    if (!v) throw new HttpError(503, 'VAULT_LOCKED', '密钥库未解锁：请先在控制台登录一次，再让外部工具调用网关');
    return v.dek;
  }

  private listEnabledProviders(): ProviderRow[] {
    return this.db.read((d) => d.prepare('SELECT * FROM providers WHERE enabled = 1 ORDER BY created_at').all() as ProviderRow[]);
  }

  private publicModelIds(): string[] {
    const set = new Set<string>();
    for (const p of this.listEnabledProviders()) {
      const models = JSON.parse(p.models || '[]') as string[];
      for (const m of models) {
        set.add(m);
        set.add(`${p.name}/${m}`);
      }
    }
    return [...set];
  }

  private resolveTarget(requestedModel: string): { provider: ProviderRow; model: string } {
    const providers = this.listEnabledProviders();
    const model = requestedModel.trim();
    if (model && model !== 'default') {
      // providerName/modelId 或 providerId/modelId 形式优先
      for (const p of providers) {
        for (const prefix of [`${p.name}/`, `${p.id}/`]) {
          if (model.startsWith(prefix) && model.length > prefix.length) {
            return { provider: p, model: model.slice(prefix.length) };
          }
        }
      }
      for (const p of providers) {
        const models = JSON.parse(p.models || '[]') as string[];
        if (models.includes(model)) return { provider: p, model };
      }
    }
    const route = this.gateway.resolveRoute({});
    if (route) {
      const p = providers.find((x) => x.id === route.providerId) ?? this.gateway.getProvider(route.providerId);
      if (p && p.enabled) return { provider: p, model: route.model };
    }
    throw new HttpError(404, 'MODEL_NOT_FOUND', `未找到可用模型或供应商：${model || '(空)'}，请先在服务端模型页添加供应商并配置模型`);
  }

  private async callUpstream(messages: { role: 'system' | 'user' | 'assistant'; content: string }[], providerId: string, model: string, maxTokens?: number, depth?: ThinkingDepth) {
    const dek = this.adminDek();
    return this.gateway.chat({
      providerId,
      model,
      messages,
      maxTokens: maxTokens && maxTokens > 0 ? Math.min(maxTokens, 32768) : undefined,
      thinkingDepth: depth,
      project: 'external-gateway',
    }, dek);
  }

  async listModels(ctx: Ctx): Promise<void> {
    this.ensureAuth(ctx);
    const data = this.publicModelIds().map((id) => ({
      id,
      object: 'model',
      type: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'nexuscontrol',
    }));
    ctx.jsonRes(200, { object: 'list', data }, { 'access-control-allow-origin': '*' });
  }

  async chatCompletions(ctx: Ctx): Promise<void> {
    this.ensureAuth(ctx);
    const body = ctx.json ?? {};
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [];
    for (const m of Array.isArray(body.messages) ? body.messages : []) {
      const role = m.role === 'system' || m.role === 'developer' ? 'system' : m.role === 'assistant' ? 'assistant' : 'user';
      messages.push({ role, content: flattenContent(m.content) });
    }
    if (!messages.length) throw new HttpError(400, 'BAD_REQUEST', 'messages 不能为空');
    const target = this.resolveTarget(String(body.model ?? ''));
    const depth: ThinkingDepth = body.reasoning_effort === 'low' ? 'low' : body.reasoning_effort === 'high' ? 'high' : 'medium';
    const result = await this.callUpstream(messages, target.provider.id, target.model, Number(body.max_tokens ?? body.max_completion_tokens ?? 0) || undefined, depth);
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-${crypto.randomBytes(10).toString('hex')}`;
    if (body.stream === true) {
      writeSseHeaders(ctx.res);
      ctx.state.hijacked = true;
      ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: target.model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: target.model, choices: [{ index: 0, delta: { content: result.content }, finish_reason: null }] })}\n\n`);
      ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: target.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      ctx.res.write('data: [DONE]\n\n');
      ctx.res.end();
      return;
    }
    ctx.jsonRes(
      200,
      {
        id,
        object: 'chat.completion',
        created,
        model: body.model || target.model,
        choices: [{ index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, total_tokens: result.usage.promptTokens + result.usage.completionTokens },
      },
      { 'access-control-allow-origin': '*' },
    );
  }

  /** Anthropic Messages API 兼容（Claude Code 直接可用：ANTHROPIC_BASE_URL 指向 http://<host>:8080） */
  async anthropicMessages(ctx: Ctx): Promise<void> {
    this.ensureAuth(ctx);
    const body = ctx.json ?? {};
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [];
    if (body.system) messages.push({ role: 'system', content: flattenContent(body.system) });
    for (const m of Array.isArray(body.messages) ? body.messages : []) {
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      messages.push({ role, content: flattenContent(m.content) });
    }
    if (!messages.length) throw new HttpError(400, 'BAD_REQUEST', 'messages 不能为空');
    const target = this.resolveTarget(String(body.model ?? ''));
    const result = await this.callUpstream(messages, target.provider.id, target.model, Number(body.max_tokens ?? 0) || undefined, 'medium');
    const id = `msg_${crypto.randomBytes(12).toString('hex')}`;
    if (body.stream === true) {
      writeSseHeaders(ctx.res);
      ctx.state.hijacked = true;
      ctx.res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], model: body.model || target.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: result.usage.promptTokens, output_tokens: 0 } } })}\n\n`);
      ctx.res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      ctx.res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: result.content } })}\n\n`);
      ctx.res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      ctx.res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: result.usage.completionTokens } })}\n\n`);
      ctx.res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      ctx.res.end();
      return;
    }
    ctx.jsonRes(
      200,
      {
        id,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: result.content }],
        model: body.model || target.model,
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: result.usage.promptTokens, output_tokens: result.usage.completionTokens },
      },
      { 'access-control-allow-origin': '*' },
    );
  }

  /** OpenAI Responses API 简易兼容 */
  async responses(ctx: Ctx): Promise<void> {
    this.ensureAuth(ctx);
    const body = ctx.json ?? {};
    const rawInput = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : [];
    const messages = rawInput.map((m: any) => ({
      role: (m.role === 'system' ? 'system' : m.role === 'assistant' ? 'assistant' : 'user') as 'system' | 'assistant' | 'user',
      content: flattenContent(m.content),
    }));
    if (body.instructions) messages.unshift({ role: 'system', content: flattenContent(body.instructions) });
    const target = this.resolveTarget(String(body.model ?? ''));
    const result = await this.callUpstream(messages, target.provider.id, target.model);
    const id = `resp_${crypto.randomBytes(10).toString('hex')}`;
    ctx.jsonRes(
      200,
      {
        id,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: body.model || target.model,
        output: [{ id: uuid('msg'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: result.content, annotations: [] }] }],
        usage: { input_tokens: result.usage.promptTokens, output_tokens: result.usage.completionTokens, total_tokens: result.usage.promptTokens + result.usage.completionTokens },
      },
      { 'access-control-allow-origin': '*' },
    );
  }
}

function writeSseHeaders(res: import('node:http').ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
    'x-accel-buffering': 'no',
  });
}

export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b === 'object') {
          const blk = b as Record<string, any>;
          if (typeof blk.text === 'string') return blk.text;
          if (blk.type === 'tool_result' && blk.content !== undefined) return `工具结果：${flattenContent(blk.content)}`;
          if (blk.type === 'tool_use') return `工具调用 ${blk.name ?? ''}：${JSON.stringify(blk.input ?? {})}`;
          return JSON.stringify(blk);
        }
        return String(b ?? '');
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return typeof content === 'object' ? JSON.stringify(content) : String(content);
}

export { GatewayError };
