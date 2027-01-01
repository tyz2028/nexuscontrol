import crypto from 'node:crypto';
import http from 'node:http';
import { Db } from './db.js';
import { ModelGateway, ProviderRow } from './gateway.js';
import { HttpError, Ctx } from './http.js';

/** 带工具调用（tools / tool_calls / tool_use / function_call）的三协议桥接与原生透传。 */

export function openaiChatUrl(baseUrl: string): string {
  const b = baseUrl.replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  return `${b}/chat/completions`;
}

export function anthropicMessagesUrl(baseUrl: string): string {
  const b = baseUrl.replace(/\/+$/, '');
  if (b.endsWith('/messages')) return b;
  if (b.endsWith('/v1')) return `${b}/messages`;
  return `${b}/v1/messages`;
}

function writeSse(res: http.ServerResponse, state: Ctx['state']): void {
  state.hijacked = true;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
    'x-accel-buffering': 'no',
  });
}

function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b: any) => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object') return String((b as any).text ?? (b as any).content ?? '');
      return '';
    }).filter(Boolean).join('\n');
  }
  return c === undefined || c === null ? '' : String(c);
}

/** OpenAI content -> 保留工具调用时不拍平，纯文本时压成字符串以兼容传统上游 */
export function normalizeOpenAIContent(c: unknown): unknown {
  if (!Array.isArray(c)) return c;
  const onlyText = c.every((b: any) => b && typeof b === 'object' && (b as any).type === 'text');
  if (onlyText) return contentText(c);
  return c;
}

export function openaiToolsFromAnthropic(tools: any[]): any[] | undefined {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools
    .filter((t) => t && (t.name || t.function?.name))
    .map((t) => t.type === 'function' && t.function
      ? t
      : { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema || t.parameters || { type: 'object', properties: {} } } });
}

export function anthropicToolsFromOpenAI(tools: any[]): any[] | undefined {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map((t) => {
    if (t && t.type === 'function' && t.function) {
      return { name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object', properties: {} } };
    }
    if (t && t.name) return { name: t.name, description: t.description || '', input_schema: t.input_schema || { type: 'object', properties: {} } };
    return null;
  }).filter(Boolean);
}

/** Anthropic Messages 请求体 -> OpenAI Chat Completions 请求体（保留 tool_use / tool_result） */
export function anthropicToChatBody(body: any, modelOverride?: string): Record<string, any> {
  const messages: any[] = [];
  if (body.system) {
    const sys = Array.isArray(body.system) ? contentText(body.system) : String(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string' || m.content == null) {
      messages.push({ role, content: m.content ?? '' });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    const toolResults = blocks.filter((b: any) => b?.type === 'tool_result');
    const toolUses = blocks.filter((b: any) => b?.type === 'tool_use');
    const texts = blocks.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text || '')).join('\n');
    if (role === 'assistant') {
      const msg: Record<string, any> = { role: 'assistant', content: texts || null };
      if (toolUses.length) msg.tool_calls = toolUses.map((t: any) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: typeof t.input === 'string' ? t.input : JSON.stringify(t.input ?? {}) } }));
      messages.push(msg);
    } else {
      if (texts) messages.push({ role: 'user', content: texts });
      for (const tr of toolResults) {
        messages.push({ role: 'tool', tool_call_id: tr.tool_use_id, content: typeof tr.content === 'string' ? tr.content : contentText(tr.content) });
      }
    }
  }
  const out: Record<string, any> = {
    model: modelOverride || body.model,
    messages,
    max_tokens: Math.min(Number(body.max_tokens || 8192), 65536),
    stream: Boolean(body.stream),
  };
  const tools = openaiToolsFromAnthropic(body.tools || []);
  if (tools) out.tools = tools;
  if (body.tool_choice) {
    const tc = body.tool_choice;
    out.tool_choice = tc.type === 'auto' ? 'auto' : tc.type === 'any' ? 'required' : tc.type === 'tool' ? { type: 'function', function: { name: tc.name } } : tc;
  }
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.stop_sequences) out.stop = body.stop_sequences;
  return out;
}

/** OpenAI 非流式 Chat JSON -> Anthropic Message JSON */
export function chatJsonToAnthropic(data: any, model: string): Record<string, any> {
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  const msg = choice?.message || {};
  const content: any[] = [];
  if (msg.content) content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : contentText(msg.content) });
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    let input: unknown = {};
    try { input = JSON.parse(tc.function?.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`, name: tc.function?.name || 'tool', input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  const finish = choice?.finish_reason;
  const stopReason = finish === 'tool_calls' || content.some((c) => c.type === 'tool_use') ? 'tool_use' : finish === 'length' ? 'max_tokens' : finish === 'stop' ? 'end_turn' : finish || 'end_turn';
  return {
    id: data.id || `msg_${crypto.randomBytes(10).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: data.usage?.prompt_tokens || 0, output_tokens: data.usage?.completion_tokens || 0 },
  };
}

/** Responses 输入项 -> OpenAI Chat 消息（处理 function_call 与 function_call_output） */
export function responsesToChatBody(body: any, modelOverride?: string): Record<string, any> {
  const messages: any[] = [];
  if (body.instructions) messages.push({ role: 'system', content: typeof body.instructions === 'string' ? body.instructions : contentText(body.instructions) });
  const input = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : [];
  let pendingCalls: any[] = [];
  const flushCalls = () => {
    if (!pendingCalls.length) return;
    messages.push({ role: 'assistant', content: null, tool_calls: pendingCalls });
    pendingCalls = [];
  };
  for (const item of input) {
    if (!item) continue;
    const t = item.type || (item.role ? 'message' : '');
    if (t === 'function_call') {
      pendingCalls.push({ id: item.call_id || item.id || `call_${crypto.randomBytes(5).toString('hex')}`, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
      continue;
    }
    if (t === 'function_call_output') {
      flushCalls();
      messages.push({ role: 'tool', tool_call_id: item.call_id || item.id, content: typeof item.output === 'string' ? item.output : contentText(item.output) });
      continue;
    }
    flushCalls();
    const role = item.role === 'developer' || item.role === 'system' ? 'system' : item.role === 'assistant' ? 'assistant' : 'user';
    let content: unknown = item.content;
    if (Array.isArray(content)) {
      content = content.map((b: any) => {
        if (b?.type === 'input_text' || b?.type === 'output_text') return { type: 'text', text: b.text || '' };
        if (b?.type === 'input_image') return { type: 'image_url', image_url: { url: b.image_url || b.file_url || '' } };
        return b;
      });
    }
    messages.push({ role, content: normalizeOpenAIContent(content) });
  }
  flushCalls();

  const tools = Array.isArray(body.tools) ? body.tools.map((t: any) => {
    if (t?.type === 'function' && t.function) return t;
    if (t?.type === 'function' && t.name) return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } };
    return null;
  }).filter(Boolean) : undefined;

  const out: Record<string, any> = { model: modelOverride || body.model, messages, stream: Boolean(body.stream) };
  if (tools?.length) out.tools = tools;
  if (body.tool_choice) out.tool_choice = typeof body.tool_choice === 'string' ? body.tool_choice : body.tool_choice;
  if (body.max_output_tokens) out.max_tokens = body.max_output_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  return out;
}

export function chatJsonToResponses(data: any, model: string): Record<string, any> {
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  const msg = choice?.message || {};
  const output: any[] = [];
  if (msg.content) {
    output.push({ id: `msg_${crypto.randomBytes(8).toString('hex')}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: typeof msg.content === 'string' ? msg.content : contentText(msg.content), annotations: [] }] });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    output.push({ id: `fc_${crypto.randomBytes(8).toString('hex')}`, type: 'function_call', status: 'completed', call_id: tc.id || `call_${crypto.randomBytes(5).toString('hex')}`, name: tc.function?.name || 'tool', arguments: tc.function?.arguments || '{}' });
  }
  return {
    id: data.id?.startsWith('resp_') ? data.id : `resp_${crypto.randomBytes(10).toString('hex')}`,
    object: 'response',
    created_at: data.created || Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output,
    usage: { input_tokens: data.usage?.prompt_tokens || 0, output_tokens: data.usage?.completion_tokens || 0, total_tokens: (data.usage?.prompt_tokens || 0) + (data.usage?.completion_tokens || 0) },
  };
}

/** 按事件流增量读取 OpenAI Chat SSE，逐 chunk 回调（支持跨 chunk 断行） */
export async function consumeSseData(res: Response, onData: (obj: any) => void, onEnd: () => void): Promise<void> {
  if (!res.body) { onEnd(); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { onData(JSON.parse(payload)); } catch { /* 忽略不完整非 JSON 行 */ }
      }
    }
    const tail = buf.trim();
    if (tail.startsWith('data:') && tail.slice(5).trim() && tail.slice(5).trim() !== '[DONE]') {
      try { onData(JSON.parse(tail.slice(5).trim())); } catch { /* ignore */ }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  onEnd();
}

export class ToolAwareBridge {
  constructor(
    private readonly gateway: ModelGateway,
    private readonly getDek: () => Buffer,
    private readonly resolveTarget: (model: string) => { provider: ProviderRow; model: string },
  ) {}

  private async callChatUpstream(target: { provider: ProviderRow; model: string }, body: Record<string, any>, extraHeaders: Record<string, string> = {}): Promise<Response> {
    const key = await this.gateway.resolveApiKey(target.provider, this.getDek());
    const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(openaiChatUrl(target.provider.base_url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, model: target.model }),
      signal: AbortSignal.timeout(300_000),
    });
    return res;
  }

  private record(target: { provider: ProviderRow; model: string }, p: number, c: number): void {
    void this.gateway.recordUsage({
      providerId: target.provider.id, providerLabel: target.provider.label, model: target.model,
      project: 'agent-gateway', promptTokens: p, completionTokens: c, cachedTokens: 0,
    }).catch(() => undefined);
  }

  async chatCompletions(ctx: Ctx): Promise<void> {
    const body = { ...(ctx.json ?? {}) };
    const target = this.resolveTarget(String(body.model ?? ''));
    body.model = target.model;
    body.messages = (Array.isArray(body.messages) ? body.messages : []).map((m: any) => ({ ...m, content: normalizeOpenAIContent(m.content) }));
    if (!body.messages.length) throw new HttpError(400, 'BAD_REQUEST', 'messages 不能为空');

    let upstream: Response;
    if (target.provider.protocol === 'anthropic') {
      // Anthropic 上游 -> 转换请求，再把 Anthropic 响应翻回 OpenAI Chat
      const anthBody = chatToAnthropicBody(body);
      const key = await this.gateway.resolveApiKey(target.provider, this.getDek());
      upstream = await fetch(anthropicMessagesUrl(target.provider.base_url), {
        method: 'POST',
        headers: anthropicHeaders(key, ctx.req),
        body: JSON.stringify({ ...anthBody, stream: Boolean(body.stream) }),
        signal: AbortSignal.timeout(300_000),
      });
      if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
      if (body.stream !== true || !String(upstream.headers.get('content-type')).includes('text/event-stream')) {
        const aj = await upstream.json();
        const chat = anthropicJsonToChat(aj, target.model);
        if (body.stream === true) return sendChatJsonAsSse(ctx, chat, target.model, (p, c) => this.record(target, p, c));
        this.record(target, chat.usage.prompt_tokens, chat.usage.completion_tokens);
        return ctx.jsonRes(200, chat, { 'access-control-allow-origin': '*' });
      }
      return streamAnthropicSseToChat(ctx, upstream, target.model, (p, c) => this.record(target, p, c));
    }

    // openai / ollama OpenAI 兼容层：原生透传 Chat Completions，完整保留 tools / tool_calls
    upstream = await this.callChatUpstream(target, body);
    if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
    const isSse = String(upstream.headers.get('content-type') || '').includes('text/event-stream');
    if (body.stream !== true) {
      const json = await upstream.json();
      const p = Number(json.usage?.prompt_tokens || 0), c = Number(json.usage?.completion_tokens || 0);
      this.record(target, p, c);
      return ctx.jsonRes(200, json, { 'access-control-allow-origin': '*' });
    }
    if (!isSse) {
      const json = await upstream.json();
      return sendChatJsonAsSse(ctx, json, target.model, (p, c) => this.record(target, p, c));
    }
    writeSse(ctx.res, ctx.state);
    let p = 0, c = 0;
    await consumeSseDataRaw(upstream, (rawLine) => {
      ctx.res.write(`data: ${rawLine}\n\n`);
    }, () => {
      ctx.res.write('data: [DONE]\n\n');
      ctx.res.end();
    }, (usage) => { p = usage.p || p; c = usage.c || c; }, () => { /* [DONE] 收到 */ });
    this.record(target, p, c);
  }

  async anthropicMessages(ctx: Ctx): Promise<void> {
    const body = ctx.json ?? {};
    const target = this.resolveTarget(String(body.model ?? ''));
    if (target.provider.protocol === 'anthropic') {
      const key = await this.gateway.resolveApiKey(target.provider, this.getDek());
      const upstream = await fetch(anthropicMessagesUrl(target.provider.base_url), {
        method: 'POST',
        headers: anthropicHeaders(key, ctx.req),
        body: JSON.stringify({ ...body, model: target.model }),
        signal: AbortSignal.timeout(300_000),
      });
      if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
      const isSse = String(upstream.headers.get('content-type') || '').includes('text/event-stream');
      if (body.stream !== true) {
        const json = await upstream.json();
        this.record(target, json.usage?.input_tokens || 0, json.usage?.output_tokens || 0);
        return ctx.jsonRes(200, json, { 'access-control-allow-origin': '*' });
      }
      if (!isSse) {
        const json = await upstream.json();
        return sendAnthropicJsonAsSse(ctx, json, (p, c) => this.record(target, p, c));
      }
      writeSse(ctx.res, ctx.state);
      ctx.res.on('close', () => { /* 上游 reader 随流结束释放 */ });
      await pipeRawSse(upstream, ctx.res, () => { this.record(target, 0, 0); });
      return;
    }

    // OpenAI 兼容上游 -> Anthropic 客户端（Claude Code 接 DeepSeek 等场景）：工具级双向转换
    const chatBody = anthropicToChatBody(body, target.model);
    const upstream = await this.callChatUpstream(target, chatBody);
    if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
    if (body.stream !== true) {
      const cj = await upstream.json();
      const aj = chatJsonToAnthropic(cj, target.model);
      this.record(target, aj.usage.input_tokens, aj.usage.output_tokens);
      return ctx.jsonRes(200, aj, { 'access-control-allow-origin': '*' });
    }
    writeSse(ctx.res, ctx.state);
    await chatToAnthropicLive(ctx.res, upstream, target.model, (p, c) => this.record(target, p, c));
  }

  async responses(ctx: Ctx): Promise<void> {
    const body = ctx.json ?? {};
    const target = this.resolveTarget(String(body.model ?? ''));
    const isNativeResponses = /api\.openai\.com/i.test(target.provider.base_url) || ctx.req.headers['x-nexus-raw-responses'] === '1';

    if (target.provider.protocol === 'openai' && isNativeResponses) {
      const key = await this.gateway.resolveApiKey(target.provider, this.getDek());
      const base = target.provider.base_url.replace(/\/+$/, '');
      const url = base.endsWith('/v1') ? `${base}/responses` : `${base}/v1/responses`;
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ ...body, model: target.model }),
        signal: AbortSignal.timeout(300_000),
      });
      if (upstream.ok) {
        if (body.stream !== true || !String(upstream.headers.get('content-type')).includes('text/event-stream')) {
          const json = await upstream.json();
          this.record(target, json.usage?.input_tokens || 0, json.usage?.output_tokens || 0);
          return ctx.jsonRes(200, json, { 'access-control-allow-origin': '*' });
        }
        writeSse(ctx.res, ctx.state);
        await pipeRawSse(upstream, ctx.res, () => this.record(target, 0, 0));
        return;
      }
      // 上游不支持 /responses 时降级到 Chat 桥接
      await upstream.text().catch(() => '');
    }

    if (target.provider.protocol === 'anthropic') {
      const chat = responsesToChatBody(body, target.model);
      const abody = chatToAnthropicBody(chat);
      const key = await this.gateway.resolveApiKey(target.provider, this.getDek());
      const upstream = await fetch(anthropicMessagesUrl(target.provider.base_url), {
        method: 'POST',
        headers: anthropicHeaders(key, ctx.req),
        body: JSON.stringify({ ...abody, stream: false }),
        signal: AbortSignal.timeout(300_000),
      });
      if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
      const aj = await upstream.json();
      const cj = anthropicJsonToChat(aj, target.model);
      const rj = chatJsonToResponses(cj, target.model);
      this.record(target, rj.usage.input_tokens, rj.usage.output_tokens);
      if (body.stream === true) return sendResponsesJsonAsSse(ctx, rj);
      return ctx.jsonRes(200, rj, { 'access-control-allow-origin': '*' });
    }

    const chatBody = responsesToChatBody(body, target.model);
    const upstream = await this.callChatUpstream(target, chatBody);
    if (!upstream.ok) throw new HttpError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 300)}`);
    if (body.stream !== true) {
      const cj = await upstream.json();
      const rj = chatJsonToResponses(cj, target.model);
      this.record(target, rj.usage.input_tokens, rj.usage.output_tokens);
      return ctx.jsonRes(200, rj, { 'access-control-allow-origin': '*' });
    }
    if (!String(upstream.headers.get('content-type') || '').includes('text/event-stream')) {
      const cj = await upstream.json();
      return sendResponsesJsonAsSse(ctx, chatJsonToResponses(cj, target.model), (p, c) => this.record(target, p, c));
    }
    writeSse(ctx.res, ctx.state);
    await chatToResponsesLive(ctx.res, upstream, target.model, (p, c) => this.record(target, p, c));
  }
}

async function consumeSseDataRaw(res: Response, onLine: (line: string) => void, onEnd: () => void, onUsage: (u: { p: number; c: number }) => void, onDone: () => void): Promise<void> {
  if (!res.body) { onEnd(); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') { onDone(); continue; }
        try {
          const j = JSON.parse(payload);
          if (j.usage) onUsage({ p: j.usage.prompt_tokens || 0, c: j.usage.completion_tokens || 0 });
        } catch { /* ignore */ }
        onLine(payload);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  onEnd();
}

async function pipeRawSse(upstream: Response, out: http.ServerResponse, done: () => void): Promise<void> {
  if (!upstream.body) { out.end(); done(); return; }
  const reader = upstream.body.getReader();
  try {
    for (;;) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      if (value) out.write(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
    out.end();
    done();
  }
}

function anthropicHeaders(key: string | undefined, req: http.IncomingMessage): Record<string, string> {
  const h: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01'),
  };
  if (key) h['x-api-key'] = key;
  const beta = req.headers['anthropic-beta'];
  if (beta) h['anthropic-beta'] = Array.isArray(beta) ? beta.join(',') : String(beta);
  return h;
}

export function chatToAnthropicBody(body: any): Record<string, any> {
  const messages: any[] = [];
  const sysParts: string[] = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (m.role === 'system' || m.role === 'developer') { sysParts.push(contentText(m.content)); continue; }
    if (m.role === 'tool') {
      // 合并连续 tool 消息到一条 user tool_result 数组
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: contentText(m.content) };
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content.every((b: any) => b.type === 'tool_result')) prev.content.push(block);
      else messages.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: any[] = [];
      const t = m.content ? contentText(m.content) : '';
      if (t) blocks.push({ type: 'text', text: t });
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        let input: unknown = {};
        try { input = JSON.parse(tc.function?.arguments || '{}'); } catch { input = {}; }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name || 'tool', input });
      }
      messages.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }] });
      continue;
    }
    messages.push({ role: 'user', content: Array.isArray(m.content) ? m.content.map((b: any) => b.type === 'image_url' ? { type: 'image', source: { type: 'url', url: b.image_url?.url } } : b) : String(m.content ?? '') });
  }
  const out: Record<string, any> = { model: body.model, max_tokens: Math.min(Number(body.max_tokens || body.max_completion_tokens || 8192), 65536), messages, stream: Boolean(body.stream) };
  const sys = sysParts.filter(Boolean).join('\n\n');
  if (sys) out.system = sys;
  const tools = anthropicToolsFromOpenAI(body.tools || []);
  if (tools?.length) out.tools = tools;
  if (body.tool_choice) {
    const tc = body.tool_choice;
    out.tool_choice = tc === 'auto' ? { type: 'auto' } : tc === 'required' ? { type: 'any' } : tc?.type === 'function' ? { type: 'tool', name: tc.function?.name } : { type: 'auto' };
  }
  return out;
}

export function anthropicJsonToChat(aj: any, model: string): any {
  const content = Array.isArray(aj.content) ? aj.content : [];
  const texts = content.filter((b: any) => b.type === 'text').map((b: any) => b.text || '').join('');
  const toolUses = content.filter((b: any) => b.type === 'tool_use');
  const message: any = { role: 'assistant', content: texts || null };
  if (toolUses.length) message.tool_calls = toolUses.map((t: any) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } }));
  return {
    id: aj.id || `chatcmpl-${crypto.randomBytes(10).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: toolUses.length ? 'tool_calls' : aj.stop_reason === 'max_tokens' ? 'length' : 'stop' }],
    usage: { prompt_tokens: aj.usage?.input_tokens || 0, completion_tokens: aj.usage?.output_tokens || 0, total_tokens: (aj.usage?.input_tokens || 0) + (aj.usage?.output_tokens || 0) },
  };
}

function sendChatJsonAsSse(ctx: Ctx, chat: any, model: string, onUsage?: (p: number, c: number) => void): void {
  writeSse(ctx.res, ctx.state);
  const created = Math.floor(Date.now() / 1000);
  const id = chat.id || `chatcmpl-${crypto.randomBytes(10).toString('hex')}`;
  const msg = chat.choices?.[0]?.message || {};
  ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
  if (msg.content) ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }] })}\n\n`);
  for (const [i, tc] of (msg.tool_calls || []).entries()) {
    ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments || '{}' } }] }, finish_reason: null }] })}\n\n`);
  }
  const reason = msg.tool_calls?.length ? 'tool_calls' : (chat.choices?.[0]?.finish_reason || 'stop');
  ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`);
  ctx.res.write('data: [DONE]\n\n');
  ctx.res.end();
  onUsage?.(chat.usage?.prompt_tokens || 0, chat.usage?.completion_tokens || 0);
}

async function streamAnthropicSseToChat(ctx: Ctx, upstream: Response, model: string, onUsage?: (p: number, c: number) => void): Promise<void> {
  writeSse(ctx.res, ctx.state);
  const id = `chatcmpl-${crypto.randomBytes(10).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const sendChunk = (delta: any, finish: string | null) => ctx.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  sendChunk({ role: 'assistant' }, null);
  let textIdx = 0;
  const toolBlocks = new Map<number, number>(); // anthropic block index -> openai tool index
  let nextTool = 0;
  let p = 0, c = 0, hasTool = false;
  const parser = new AnthropicSseParser({
    onText: (t) => { void textIdx; sendChunk({ content: t }, null); },
    onToolStart: (ai, tid, name) => { hasTool = true; const ti = nextTool++; toolBlocks.set(ai, ti); sendChunk({ tool_calls: [{ index: ti, id: tid, type: 'function', function: { name, arguments: '' } }] }, null); },
    onToolDelta: (ai, part) => { const ti = toolBlocks.get(ai); if (ti !== undefined) sendChunk({ tool_calls: [{ index: ti, function: { arguments: part } }] }, null); },
    onUsage: (pi, ci) => { p = pi || p; c = ci || c; },
  });
  await parser.feedStream(upstream);
  sendChunk({}, hasTool ? 'tool_calls' : 'stop');
  ctx.res.write('data: [DONE]\n\n');
  ctx.res.end();
  onUsage?.(p, c);
}

/** 增量解析 Anthropic SSE 事件 */
class AnthropicSseParser {
  private buf = '';
  private handlers: { onText: (t: string) => void; onToolStart: (idx: number, id: string, name: string) => void; onToolDelta: (idx: number, part: string) => void; onUsage: (p: number, c: number) => void };
  constructor(h: AnthropicSseParser['handlers']) { this.handlers = h; }
  pushText(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      let ev: any;
      try { ev = JSON.parse(raw); } catch { continue; }
      const t = ev.type;
      if (t === 'message_start') this.handlers.onUsage(ev.message?.usage?.input_tokens || 0, 0);
      else if (t === 'content_block_start') {
        const cb = ev.content_block || {};
        if (cb.type === 'tool_use') this.handlers.onToolStart(ev.index ?? 0, cb.id || `toolu_${crypto.randomBytes(5).toString('hex')}`, cb.name || 'tool');
        else if (cb.text) this.handlers.onText(String(cb.text));
      } else if (t === 'content_block_delta') {
        const d = ev.delta || {};
        if (d.type === 'text_delta' && d.text) this.handlers.onText(d.text);
        else if (d.type === 'input_json_delta' && d.partial_json) this.handlers.onToolDelta(ev.index ?? 0, d.partial_json);
      } else if (t === 'message_delta') {
        this.handlers.onUsage(0, ev.usage?.output_tokens || 0);
      }
    }
  }
  async feedStream(res: Response): Promise<void> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) this.pushText(dec.decode(value, { stream: true }));
      }
      this.pushText(dec.decode());
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
}

function sendAnthropicJsonAsSse(ctx: Ctx, aj: any, onUsage?: (p: number, c: number) => void): void {
  writeSse(ctx.res, ctx.state);
  const msg = { ...aj, id: aj.id || `msg_${crypto.randomBytes(8).toString('hex')}`, content: [] };
  ctx.res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...msg, usage: { input_tokens: aj.usage?.input_tokens || 0, output_tokens: 0 } } })}\n\n`);
  let idx = 0;
  for (const b of aj.content || []) {
    const i = idx++;
    if (b.type === 'text') {
      ctx.res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } })}\n\n`);
      ctx.res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text || '' } })}\n\n`);
    } else if (b.type === 'tool_use') {
      ctx.res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } })}\n\n`);
      ctx.res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } })}\n\n`);
    } else continue;
    ctx.res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: i })}\n\n`);
  }
  ctx.res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: aj.stop_reason || 'end_turn', stop_sequence: null }, usage: { output_tokens: aj.usage?.output_tokens || 0 } })}\n\n`);
  ctx.res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  ctx.res.end();
  onUsage?.(aj.usage?.input_tokens || 0, aj.usage?.output_tokens || 0);
}

/** OpenAI Chat SSE -> Anthropic SSE 实时流转换 */
async function chatToAnthropicLive(out: http.ServerResponse, upstream: Response, model: string, onUsage?: (p: number, c: number) => void): Promise<void> {
  const msgId = `msg_${crypto.randomBytes(10).toString('hex')}`;
  const send = (event: string, obj: unknown) => out.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });

  let textBlockIdx: number | null = null;
  let nextBlock = 0;
  let hasTool = false;
  let finish = 'end_turn';
  const toolBlocks = new Map<number, { anthIdx: number; open: boolean }>();
  let p = 0, c = 0;

  const closeText = () => {
    if (textBlockIdx !== null) { send('content_block_stop', { type: 'content_block_stop', index: textBlockIdx }); textBlockIdx = null; }
  };

  await consumeSseData(upstream, (j) => {
    if (j.usage) { p = j.usage.prompt_tokens || p; c = j.usage.completion_tokens || c; }
    const ch = j.choices?.[0];
    if (!ch) return;
    const d = ch.delta || {};
    if (d.content) {
      if (textBlockIdx === null) { textBlockIdx = nextBlock++; send('content_block_start', { type: 'content_block_start', index: textBlockIdx, content_block: { type: 'text', text: '' } }); }
      send('content_block_delta', { type: 'content_block_delta', index: textBlockIdx, delta: { type: 'text_delta', text: String(d.content) } });
    }
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const idx = Number(tc.index || 0);
      let st = toolBlocks.get(idx);
      if (!st) {
        closeText();
        hasTool = true;
        const ai = nextBlock++;
        st = { anthIdx: ai, open: true };
        toolBlocks.set(idx, st);
        send('content_block_start', { type: 'content_block_start', index: ai, content_block: { type: 'tool_use', id: tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`, name: tc.function?.name || 'tool', input: {} } });
      }
      if (tc.function?.arguments) send('content_block_delta', { type: 'content_block_delta', index: st.anthIdx, delta: { type: 'input_json_delta', partial_json: String(tc.function.arguments) } });
    }
    if (ch.finish_reason) finish = ch.finish_reason === 'tool_calls' ? 'tool_use' : ch.finish_reason === 'length' ? 'max_tokens' : 'end_turn';
  }, () => {
    closeText();
    for (const st of toolBlocks.values()) if (st.open) { send('content_block_stop', { type: 'content_block_stop', index: st.anthIdx }); st.open = false; }
    send('message_delta', { type: 'message_delta', delta: { stop_reason: hasTool ? 'tool_use' : finish, stop_sequence: null }, usage: { output_tokens: c } });
    send('message_stop', { type: 'message_stop' });
    out.end();
    onUsage?.(p, c);
  });
}

/** OpenAI Chat SSE -> Responses SSE 实时流转换 */
async function chatToResponsesLive(out: http.ServerResponse, upstream: Response, model: string, onUsage?: (p: number, c: number) => void): Promise<void> {
  const respId = `resp_${crypto.randomBytes(10).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const send = (event: string, obj: unknown) => out.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
  const baseResp = (status: string, output: any[]) => ({ id: respId, object: 'response', created_at: created, status, model, output });
  send('response.created', { type: 'response.created', response: baseResp('in_progress', []) });
  send('response.in_progress', { type: 'response.in_progress', response: baseResp('in_progress', []) });

  let msgItemId: string | null = null;
  let msgOutputIdx = 0;
  let textBuf = '';
  let outputIndex = 0;
  const finalOutput: any[] = [];
  const tools = new Map<number, { itemId: string; callId: string; name: string; args: string; outputIndex: number; added: boolean }>();
  let p = 0, c = 0;

  const ensureMsg = () => {
    if (!msgItemId) {
      msgItemId = `msg_${crypto.randomBytes(8).toString('hex')}`;
      msgOutputIdx = outputIndex++;
      send('response.output_item.added', { type: 'response.output_item.added', output_index: msgOutputIdx, item: { id: msgItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
    }
    return msgItemId;
  };
  const flushMsg = () => {
    if (!msgItemId || !textBuf) return;
    const part = { type: 'output_text', text: textBuf, annotations: [] };
    send('response.output_text.done', { type: 'response.output_text.done', item_id: msgItemId, output_index: msgOutputIdx, content_index: 0, text: textBuf });
    const item = { id: msgItemId, type: 'message', status: 'completed', role: 'assistant', content: [part] };
    send('response.output_item.done', { type: 'response.output_item.done', output_index: msgOutputIdx, item });
    finalOutput.push({ ...item, __oi: msgOutputIdx } as any);
    msgItemId = null;
    textBuf = '';
  };

  await consumeSseData(upstream, (j) => {
    if (j.usage) { p = j.usage.prompt_tokens || p; c = j.usage.completion_tokens || c; }
    const ch = j.choices?.[0];
    if (!ch) return;
    const d = ch.delta || {};
    if (d.content) {
      const id = ensureMsg();
      textBuf += String(d.content);
      send('response.output_text.delta', { type: 'response.output_text.delta', item_id: id, output_index: msgOutputIdx, content_index: 0, delta: String(d.content) });
    }
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const idx = Number(tc.index || 0);
      let st = tools.get(idx);
      if (!st) {
        flushMsg();
        const oi = outputIndex++;
        st = { itemId: `fc_${crypto.randomBytes(8).toString('hex')}`, callId: tc.id || `call_${crypto.randomBytes(5).toString('hex')}`, name: '', args: '', outputIndex: oi, added: false };
        tools.set(idx, st);
      }
      if (tc.id) st.callId = tc.id;
      if (tc.function?.name) st.name += tc.function.name;
      if (!st.added && st.name) {
        st.added = true;
        send('response.output_item.added', { type: 'response.output_item.added', output_index: st.outputIndex, item: { id: st.itemId, type: 'function_call', status: 'in_progress', call_id: st.callId, name: st.name, arguments: '' } });
      }
      if (tc.function?.arguments) {
        st.args += String(tc.function.arguments);
        if (st.added) send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: st.itemId, output_index: st.outputIndex, delta: String(tc.function.arguments) });
      }
    }
  }, () => {
    flushMsg();
    const sorted = [...tools.values()].sort((a, b) => a.outputIndex - b.outputIndex);
    for (const st of sorted) {
      if (!st.added) {
        send('response.output_item.added', { type: 'response.output_item.added', output_index: st.outputIndex, item: { id: st.itemId, type: 'function_call', status: 'in_progress', call_id: st.callId, name: st.name || 'tool', arguments: '' } });
      }
      send('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: st.itemId, output_index: st.outputIndex, arguments: st.args || '{}' });
      const item = { id: st.itemId, type: 'function_call', status: 'completed', call_id: st.callId, name: st.name || 'tool', arguments: st.args || '{}' };
      send('response.output_item.done', { type: 'response.output_item.done', output_index: st.outputIndex, item });
      finalOutput.push({ ...item, __oi: st.outputIndex } as any);
    }
    finalOutput.sort((a: any, b: any) => (a.__oi ?? 0) - (b.__oi ?? 0));
    for (const it of finalOutput) delete (it as any).__oi;
    const completed = { ...baseResp('completed', finalOutput), usage: { input_tokens: p, output_tokens: c, total_tokens: p + c } };
    send('response.completed', { type: 'response.completed', response: completed });
    out.end();
    onUsage?.(p, c);
  });
}

function sendResponsesJsonAsSse(ctx: Ctx, rj: any, onUsage?: (p: number, c: number) => void): void {
  writeSse(ctx.res, ctx.state);
  const send = (event: string, obj: unknown) => ctx.res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
  send('response.created', { type: 'response.created', response: { ...rj, status: 'in_progress', output: [] } });
  (rj.output || []).forEach((item: any, i: number) => {
    send('response.output_item.added', { type: 'response.output_item.added', output_index: i, item: { ...item, status: 'in_progress' } });
    if (item.type === 'message') {
      const text = (item.content || []).map((c: any) => c.text || '').join('');
      send('response.output_text.delta', { type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: text });
    } else if (item.type === 'function_call') {
      send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: i, delta: item.arguments || '{}' });
      send('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: item.id, output_index: i, arguments: item.arguments || '{}' });
    }
    send('response.output_item.done', { type: 'response.output_item.done', output_index: i, item });
  });
  send('response.completed', { type: 'response.completed', response: rj });
  ctx.res.end();
  onUsage?.(rj.usage?.input_tokens || 0, rj.usage?.output_tokens || 0);
}
