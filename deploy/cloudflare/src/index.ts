// NexusControl Edge — Cloudflare Workers 原生边缘版
// 只使用 Web 标准 API（Web Crypto / fetch / D1），不依赖 node:sqlite 或 node:child_process。
import { EDGE_CONSOLE_HTML } from './console-html.js';

export interface D1StatementLike {
  bind(...args: unknown[]): D1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>;
  run(): Promise<{ success: boolean; meta?: Record<string, unknown> }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1StatementLike;
}

export interface EdgeEnv {
  DB: D1DatabaseLike;
  NEXUS_MASTER_KEY?: string;
  NEXUS_GATEWAY_API_KEY?: string;
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64encode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function b64decode(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomToken(bytes = 24): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return bytesToHex(new Uint8Array(buf));
}

async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: salt as BufferSource, iterations: 100_000, hash: 'SHA-256' }, key, 256);
  return `pbkdf2:100000:${b64encode(salt)}:${b64encode(new Uint8Array(bits))}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const salt = b64decode(parts[2]);
  const expected = b64decode(parts[3]);
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const actualBuf = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: salt as BufferSource, iterations: Number(parts[1]) || 100_000, hash: 'SHA-256' }, key, expected.length * 8);
  const actual = new Uint8Array(actualBuf);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

async function getMasterKey(env: EdgeEnv): Promise<CryptoKey> {
  let secret = (env.NEXUS_MASTER_KEY || '').trim();
  if (!secret) {
    const row = await env.DB.prepare("SELECT value FROM kv WHERE key = 'master_key'").first<{ value: string }>();
    if (row?.value) secret = row.value;
    else {
      secret = randomToken(32);
      await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('master_key', ?)").bind(secret).run();
    }
  }
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptText(key: CryptoKey, plain: string): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, encoder.encode(plain));
  return `${b64encode(iv)}:${b64encode(new Uint8Array(ct))}`;
}

async function decryptText(key: CryptoKey, blob: string): Promise<string> {
  const [ivB64, ctB64] = blob.split(':');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(ivB64) as BufferSource }, key, b64decode(ctB64) as BufferSource);
  return decoder.decode(pt);
}

async function getGatewayKey(env: EdgeEnv): Promise<string> {
  if (env.NEXUS_GATEWAY_API_KEY) return env.NEXUS_GATEWAY_API_KEY;
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = 'gateway_api_key'").first<{ value: string }>();
  if (row?.value) return row.value;
  const key = 'nexus_gw_' + randomToken(20);
  await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('gateway_api_key', ?)").bind(key).run();
  return key;
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders } });
}

function getCookie(req: Request, name: string): string {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

async function currentUser(env: EdgeEnv, req: Request): Promise<{ id: number; username: string } | null> {
  const token = getCookie(req, 'nexus_edge_session');
  if (!token) return null;
  const row = await env.DB.prepare('SELECT s.token, s.expires_at, u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').bind(token).first<{ token: string; expires_at: string; id: number; username: string }>();
  if (!row || row.expires_at < new Date().toISOString()) return null;
  return { id: row.id, username: row.username };
}

async function isGatewayAuthorized(env: EdgeEnv, req: Request): Promise<boolean> {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (bearer) {
    const expected = await getGatewayKey(env);
    if (bearer.length === expected.length) {
      let diff = 0;
      for (let i = 0; i < expected.length; i++) diff |= bearer.charCodeAt(i) ^ expected.charCodeAt(i);
      if (diff === 0) return true;
    }
  }
  return Boolean(await currentUser(env, req));
}

async function upstreamRequest(env: EdgeEnv, providerIdHint: string | undefined, model: string, kind: 'chat' | 'anthropic', body: Record<string, unknown>): Promise<Response> {
  let rows: { id: string; name: string; protocol: string; base_url: string; models: string; api_key_enc: string | null }[] = [];
  if (providerIdHint) {
    const r = await env.DB.prepare('SELECT * FROM providers WHERE id = ? AND enabled = 1').bind(providerIdHint).first<typeof rows[number]>();
    if (r) rows = [r];
  } else {
    const res = await env.DB.prepare('SELECT * FROM providers WHERE enabled = 1 ORDER BY created_at').all<typeof rows[number]>();
    rows = res.results || [];
  }
  const provider = rows.find((r) => {
    try { const ms = JSON.parse(r.models || '[]') as string[]; return ms.includes(model); } catch { return false; }
  }) || rows[0];
  if (!provider) return json({ error: { message: '未找到支持该模型的已启用供应商，请先在 Edge 控制台添加供应商', type: 'invalid_request_error' } }, 400);

  const key = await getMasterKey(env);
  const apiKey = provider.api_key_enc ? await decryptText(key, provider.api_key_enc) : '';
  const base = provider.base_url.replace(/\/+$/, '');

  if (kind === 'anthropic') {
    if (provider.protocol !== 'anthropic') return json({ error: { message: '所选供应商不是 Anthropic 协议，请使用 /v1/chat/completions' } }, 400);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': String(body['anthropic-version'] || '2023-06-01') };
    if (apiKey) headers['x-api-key'] = apiKey;
    const upstream = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ ...body, model }) });
    const resHeaders = new Headers(upstream.headers);
    resHeaders.delete('content-length');
    return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
  }

  if (provider.protocol === 'anthropic') {
    return json({ error: { message: 'Anthropic 原生供应商请通过 /v1/messages 调用，以保证 tools 与流式协议原生无损' } }, 400);
  }
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const upstream = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, model }) });
  const resHeaders = new Headers(upstream.headers);
  resHeaders.delete('content-length');
  return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
}

export default {
  async fetch(request: Request, env: EdgeEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    try {
      // 同源 CSRF 防护（API 写操作）
      if (method !== 'GET' && method !== 'HEAD' && path.startsWith('/api/')) {
        const origin = request.headers.get('origin');
        if (origin) {
          try { if (new URL(origin).host !== url.host) return json({ ok: false, error: '跨站 Origin 被拒绝' }, 403); } catch { return json({ ok: false, error: '非法 Origin' }, 403); }
        }
      }

      if (method === 'GET' && path === '/healthz') return json({ ok: true, edition: 'cloudflare-worker', version: '0.4.0' });

      if (method === 'GET' && path === '/api/auth/status') {
        const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first<{ c: number }>();
        const user = await currentUser(env, request);
        return json({ needsSetup: !c || Number(c.c) === 0, user });
      }

      if (method === 'POST' && path === '/api/auth/setup') {
        const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first<{ c: number }>();
        if (c && Number(c.c) > 0) return json({ error: '管理员已初始化，请直接登录' }, 409);
        const body = (await request.json()) as { username?: string; password?: string };
        const username = String(body.username || 'root').trim();
        const password = String(body.password || '');
        if (username.length < 2 || password.length < 6) return json({ error: '用户名至少 2 位，密码至少 6 位' }, 400);
        const hash = await hashPassword(password);
        const now = new Date().toISOString();
        await env.DB.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').bind(username, hash, now).run();
        const u = await env.DB.prepare('SELECT id, username FROM users WHERE username = ?').bind(username).first<{ id: number; username: string }>();
        const token = randomToken(24);
        const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
        await env.DB.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').bind(token, u!.id, exp).run();
        return json({ ok: true, user: u }, 201, { 'set-cookie': `nexus_edge_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` });
      }

      if (method === 'POST' && path === '/api/auth/login') {
        const body = (await request.json()) as { username?: string; password?: string };
        const u = await env.DB.prepare('SELECT id, username, password_hash FROM users WHERE username = ?').bind(String(body.username || '').trim()).first<{ id: number; username: string; password_hash: string }>();
        if (!u || !(await verifyPassword(String(body.password || ''), u.password_hash))) return json({ error: '用户名或密码错误' }, 401);
        const token = randomToken(24);
        const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
        await env.DB.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').bind(token, u.id, exp).run();
        return json({ ok: true, user: { id: u.id, username: u.username } }, 200, { 'set-cookie': `nexus_edge_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` });
      }

      if (method === 'POST' && path === '/api/auth/logout') {
        const t = getCookie(request, 'nexus_edge_session');
        if (t) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
        return json({ ok: true }, 200, { 'set-cookie': 'nexus_edge_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
      }

      // 网关接口：网关密钥或会话 Cookie 鉴权
      if (path === '/v1/models' && method === 'GET') {
        if (!(await isGatewayAuthorized(env, request))) return json({ error: '无效的网关密钥（Bearer token 或登录 Cookie）' }, 401);
        const res = await env.DB.prepare('SELECT name, models FROM providers WHERE enabled = 1').all<{ name: string; models: string }>();
        const data: { id: string; object: string; created: number; owned_by: string }[] = [];
        for (const r of res.results || []) {
          for (const m of JSON.parse(r.models || '[]') as string[]) {
            if (!data.some((d) => d.id === m)) data.push({ id: m, object: 'model', created: 1700000000, owned_by: r.name });
          }
        }
        return json({ object: 'list', data });
      }

      if ((path === '/v1/chat/completions' && method === 'POST') || (path === '/v1/messages' && method === 'POST')) {
        if (!(await isGatewayAuthorized(env, request))) return json({ error: '无效的网关密钥' }, 401);
        const body = (await request.json()) as Record<string, unknown>;
        const model = String(body.model || '');
        if (!model) return json({ error: { message: 'model 必填' } }, 400);
        return await upstreamRequest(env, undefined, model, path === '/v1/messages' ? 'anthropic' : 'chat', body);
      }

      // 管理接口：需要会话 Cookie
      if (path.startsWith('/api/')) {
        const user = await currentUser(env, request);
        if (!user) return json({ error: '请先登录' }, 401);

        if (path === '/api/providers' && method === 'GET') {
          const res = await env.DB.prepare('SELECT id, name, label, protocol, base_url, models, enabled, created_at FROM providers ORDER BY created_at').all<Record<string, unknown>>();
          return json({ items: (res.results || []).map((r) => ({ id: r.id, name: r.name, label: r.label, protocol: r.protocol, baseUrl: r.base_url, models: JSON.parse(String(r.models || '[]')), enabled: Boolean(r.enabled), createdAt: r.created_at })) });
        }

        if (path === '/api/providers' && method === 'POST') {
          const body = (await request.json()) as { name?: string; label?: string; protocol?: string; baseUrl?: string; models?: string[]; apiKey?: string };
          if (!body.name || !body.baseUrl || !Array.isArray(body.models) || !body.models.length) return json({ error: 'name、baseUrl 与 models 必填' }, 400);
          const baseUrl = body.baseUrl.replace(/\/+$/, '');
          try { const u = new URL(baseUrl); if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return json({ error: 'Base URL 必须使用 HTTPS' }, 400); } catch { return json({ error: 'Base URL 非法' }, 400); }
          const protocol = body.protocol === 'anthropic' ? 'anthropic' : 'openai';
          let enc: string | null = null;
          if (body.apiKey) enc = await encryptText(await getMasterKey(env), body.apiKey);
          const id = 'prov_' + randomToken(8);
          await env.DB.prepare('INSERT INTO providers (id, name, label, protocol, base_url, models, api_key_enc, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
            .bind(id, body.name, body.label || body.name, protocol, baseUrl, JSON.stringify(body.models), enc, new Date().toISOString()).run();
          return json({ ok: true, id }, 201);
        }

        if (path.startsWith('/api/providers/') && method === 'DELETE') {
          await env.DB.prepare('DELETE FROM providers WHERE id = ?').bind(path.split('/').pop()).run();
          return json({ ok: true });
        }

        if (path === '/api/edge/gateway-key' && method === 'GET') return json({ apiKey: await getGatewayKey(env) });
        if (path === '/api/edge/gateway-key' && method === 'POST') {
          const key = 'nexus_gw_' + randomToken(20);
          await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('gateway_api_key', ?)").bind(key).run();
          return json({ apiKey: key });
        }
      }

      // Octopus 官方 API 代理（方便边缘侧访问 Octopus 云主机与额度）
      if (path.startsWith('/api/octopus-proxy/')) {
        const sub = path.slice('/api/octopus-proxy'.length) + url.search;
        const headers = new Headers(request.headers);
        headers.delete('host');
        const res = await fetch(`https://octoterm.si${sub}`, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : request.body });
        const h = new Headers(res.headers);
        h.delete('content-length');
        return new Response(res.body, { status: res.status, headers: h });
      }

      // 静态资源或内联边缘控制台页面
      if (env.ASSETS) {
        const r = await env.ASSETS.fetch(request);
        if (r.status !== 404) return r;
      }
      if (method === 'GET') return new Response(EDGE_CONSOLE_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return json({ error: 'Not Found' }, 404);
    } catch (err) {
      return json({ error: (err as Error).message || '内部错误' }, 500);
    }
  },
};
