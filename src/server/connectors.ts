import { Db } from './db.js';
import { encryptGcm, decryptGcm } from './crypto.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';

interface ConnectorRow {
  id: string;
  name: string;
  kind: string;
  config_encrypted: string;
  scopes: string;
  enabled: number;
  status: string;
  last_check_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectorConfig {
  baseUrl?: string;
  token?: string;
  headers?: Record<string, string>;
  allowPrivate?: boolean;
}

export interface ConnectorPublic {
  id: string;
  name: string;
  kind: string;
  baseUrl: string | null;
  scopes: { read: boolean; write: boolean };
  enabled: boolean;
  status: string;
  lastCheckAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  hasToken: boolean;
}

const KINDS = ['github', 'gitlab', 'http', 'webhook'];

function defaultBase(kind: string): string {
  if (kind === 'github') return 'https://api.github.com';
  if (kind === 'gitlab') return 'https://gitlab.com/api/v4';
  return '';
}

/** 基础 SSRF 防护：默认只允许 https（localhost 调试除外），拒绝内网地址除非显式 allowPrivate */
export function assertSafeUrl(raw: string, allowPrivate = false): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('URL 非法');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('仅支持 http/https 协议');
  const host = u.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (u.protocol === 'http:' && !isLocal && !allowPrivate) throw new Error('外部连接器必须使用 HTTPS');
  if (!isLocal && !allowPrivate) {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      const priv = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127 || a === 0 || a === 169;
      if (priv) throw new Error('禁止访问内网地址（可在配置中显式开启 allowPrivate）');
    }
  }
  return u;
}

export class ConnectorService {
  constructor(private readonly db: Db) {}

  private toPublic(row: ConnectorRow, dek?: Buffer): ConnectorPublic {
    let baseUrl: string | null = row.kind === 'github' ? 'https://api.github.com' : row.kind === 'gitlab' ? 'https://gitlab.com/api/v4' : null;
    if (dek) {
      try {
        const cfg = JSON.parse(decryptGcm(dek, row.config_encrypted, 'connector.config')) as ConnectorConfig;
        baseUrl = cfg.baseUrl || baseUrl;
      } catch {
        /* 金库未解锁或数据损坏时退回默认值 */
      }
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      baseUrl,
      scopes: parseJson(row.scopes, { read: true, write: false }),
      enabled: Boolean(row.enabled),
      status: row.status,
      lastCheckAt: row.last_check_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      hasToken: true,
    };
  }

  list(dek?: Buffer): ConnectorPublic[] {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM connectors ORDER BY created_at DESC').all() as ConnectorRow[]);
    return rows.map((r) => this.toPublic(r, dek));
  }

  private row(id: string): ConnectorRow {
    const row = this.db.read((d) => d.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as ConnectorRow | undefined);
    if (!row) throw new Error('连接器不存在');
    return row;
  }

  async save(
    input: { id?: string; name?: string; kind?: string; config?: ConnectorConfig; scopes?: { read: boolean; write: boolean }; enabled?: boolean },
    dek: Buffer,
    keyVersion: number,
  ): Promise<ConnectorPublic> {
    const id = input.id || uuid('conn');
    const existing = input.id ? this.db.read((d) => d.prepare('SELECT * FROM connectors WHERE id = ?').get(input.id) as ConnectorRow | undefined) : undefined;
    if (input.id && !existing) throw new Error('连接器不存在');
    const kind = String(input.kind ?? existing?.kind ?? 'http');
    if (!KINDS.includes(kind)) throw new Error(`不支持的连接器类型：${kind}`);
    let cfg: ConnectorConfig;
    if (input.config) cfg = { ...input.config };
    else if (existing) cfg = JSON.parse(decryptGcm(dek, existing.config_encrypted, 'connector.config')) as ConnectorConfig;
    else cfg = {};
    const baseUrl = String(cfg.baseUrl ?? defaultBase(kind)).replace(/\/+$/, '');
    if (baseUrl) assertSafeUrl(baseUrl, Boolean(cfg.allowPrivate));
    cfg.baseUrl = baseUrl;
    const scopes = input.scopes ?? (existing ? parseJson(existing.scopes, { read: true, write: false }) : { read: true, write: false });
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO connectors (id, name, kind, config_encrypted, scopes, enabled, status, last_check_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, config_encrypted=excluded.config_encrypted,
             scopes=excluded.scopes, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        )
        .run(
          id,
          String(input.name ?? existing?.name ?? kind),
          kind,
          encryptGcm(dek, JSON.stringify(cfg), keyVersion, 'connector.config'),
          safeJson(scopes),
          input.enabled === undefined ? (existing?.enabled ?? 1) : input.enabled ? 1 : 0,
          existing?.status ?? 'unknown',
          existing?.last_check_at ?? null,
          existing?.created_at ?? now,
          now,
        ),
    );
    return this.toPublic(this.row(id), dek);
  }

  async remove(id: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM connectors WHERE id = ?').run(id));
  }

  private async request(id: string, dek: Buffer, method: string, pathOrUrl: string, body: unknown, requestId?: string) {
    const row = this.row(id);
    if (!row.enabled) throw new Error('连接器已禁用');
    const cfg = JSON.parse(decryptGcm(dek, row.config_encrypted, 'connector.config')) as ConnectorConfig;
    const scopes = parseJson(row.scopes, { read: true, write: false });
    const verb = method.toUpperCase();
    if (verb !== 'GET' && !scopes.write) throw new Error('该连接器未授权写入操作（scopes.write=false）');
    if (scopes.read === false && verb === 'GET') throw new Error('该连接器未授权读取操作（scopes.read=false）');
    const base = cfg.baseUrl || defaultBase(row.kind);
    if (!base) throw new Error('未配置 baseUrl');
    const full = pathOrUrl.startsWith('http') ? pathOrUrl : `${base}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    const target = assertSafeUrl(full, Boolean(cfg.allowPrivate));
    const baseOrigin = new URL(base).origin;
    if (target.origin !== baseOrigin) throw new Error('请求目标必须与连接器 baseUrl 同源');
    const headers: Record<string, string> = { accept: 'application/json', ...(cfg.headers ?? {}) };
    if (cfg.token) {
      if (row.kind === 'gitlab') headers['PRIVATE-TOKEN'] = cfg.token;
      else if (row.kind === 'github') headers.authorization = `Bearer ${cfg.token}`;
      else headers.authorization = `Bearer ${cfg.token}`;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    const start = Date.now();
    try {
      const res = await fetch(target, { method: verb, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12_000), redirect: 'manual' });
      const text = await res.text();
      this.logCall(row.id, row.kind, `${verb} ${target.pathname}`, 'direct', res.ok ? 'ok' : 'error', Date.now() - start, requestId ?? null, res.ok ? null : `HTTP ${res.status}`);
      await this.db.write((d) => d.prepare('UPDATE connectors SET status = ?, last_check_at = ?, last_error = ? WHERE id = ?').run(res.ok ? 'online' : 'error', nowIso(), res.ok ? null : `HTTP ${res.status}`, row.id));
      return { ok: res.ok, status: res.status, body: text.length > 200_000 ? text.slice(0, 200_000) : text, ms: Date.now() - start };
    } catch (err) {
      this.logCall(row.id, row.kind, `${verb} ${target.pathname}`, 'direct', 'error', Date.now() - start, requestId ?? null, (err as Error).message);
      await this.db.write((d) => d.prepare('UPDATE connectors SET status = ?, last_check_at = ?, last_error = ? WHERE id = ?').run('error', nowIso(), (err as Error).message, row.id));
      throw err;
    }
  }

  private logCall(connectorId: string, kind: string, operation: string, mode: string, status: string, ms: number, requestId: string | null, error: string | null): void {
    this.db.write((d) =>
      d
        .prepare('INSERT INTO connector_calls (ts, connector_id, kind, operation, mode, status, ms, request_id, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nowIso(), connectorId, kind, operation.slice(0, 300), mode, status, ms, requestId, error?.slice(0, 500) ?? null),
    );
  }

  async test(id: string, dek: Buffer, requestId?: string) {
    const row = this.row(id);
    const path = row.kind === 'github' ? '/user' : row.kind === 'gitlab' ? '/user' : '/';
    return this.request(id, dek, 'GET', path, undefined, requestId);
  }

  async call(id: string, dek: Buffer, input: { method?: string; path?: string; url?: string; body?: unknown }, requestId?: string) {
    const target = String(input.path ?? input.url ?? '/');
    return this.request(id, dek, String(input.method ?? 'GET'), target, input.body, requestId);
  }

  recentCalls(limit = 50) {
    return this.db.read((d) => d.prepare('SELECT * FROM connector_calls ORDER BY id DESC LIMIT ?').all(limit));
  }
}
