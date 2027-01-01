import { Db } from './db.js';
import { encryptGcm, decryptGcm } from './crypto.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';

interface NodeRow {
  id: string;
  name: string;
  url: string | null;
  token_encrypted: string | null;
  capabilities: string;
  weight: number;
  max_concurrency: number;
  enabled: number;
  status: string;
  last_seen: string | null;
  created_at: string;
  updated_at: string;
}

export interface NodePublic {
  id: string;
  name: string;
  url: string | null;
  capabilities: Record<string, unknown>;
  weight: number;
  maxConcurrency: number;
  enabled: boolean;
  status: string;
  lastSeen: string | null;
  hasToken: boolean;
  createdAt: string;
  updatedAt: string;
}

function toPublic(r: NodeRow): NodePublic {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    capabilities: parseJson<Record<string, unknown>>(r.capabilities, {}),
    weight: r.weight,
    maxConcurrency: r.max_concurrency,
    enabled: Boolean(r.enabled),
    status: r.status,
    lastSeen: r.last_seen,
    hasToken: Boolean(r.token_encrypted),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** 多节点注册与健康探测：节点可以是另一个 NexusControl 实例（/healthz 或 /api/chat 代理） */
export class NodeService {
  constructor(private readonly db: Db) {}

  list(): NodePublic[] {
    return this.db.read((d) => d.prepare('SELECT * FROM nodes ORDER BY created_at DESC').all() as NodeRow[]).map(toPublic);
  }

  async save(
    input: { id?: string; name?: string; url?: string; token?: string; capabilities?: Record<string, unknown>; weight?: number; maxConcurrency?: number; enabled?: boolean },
    dek: Buffer,
    keyVersion: number,
  ): Promise<NodePublic> {
    const id = input.id || uuid('node');
    const existing = input.id ? this.db.read((d) => d.prepare('SELECT * FROM nodes WHERE id = ?').get(input.id) as NodeRow | undefined) : undefined;
    if (input.id && !existing) throw new Error('节点不存在');
    const url = String(input.url ?? existing?.url ?? '').trim().replace(/\/+$/, '');
    if (url) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new Error('节点 URL 非法');
      }
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('节点 URL 仅支持 http/https');
    }
    let tokenEnc = existing?.token_encrypted ?? null;
    if (input.token !== undefined) {
      tokenEnc = input.token ? encryptGcm(dek, input.token, keyVersion, 'node.token') : null;
    }
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO nodes (id, name, url, token_encrypted, capabilities, weight, max_concurrency, enabled, status, last_seen, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, token_encrypted=excluded.token_encrypted,
             capabilities=excluded.capabilities, weight=excluded.weight, max_concurrency=excluded.max_concurrency, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        )
        .run(
          id,
          String(input.name ?? existing?.name ?? url ?? '未命名节点'),
          url || null,
          tokenEnc,
          safeJson(input.capabilities ?? parseJson(existing?.capabilities, {})),
          Number(input.weight ?? existing?.weight ?? 1),
          Number(input.maxConcurrency ?? existing?.max_concurrency ?? 2),
          input.enabled === undefined ? (existing?.enabled ?? 1) : input.enabled ? 1 : 0,
          existing?.status ?? 'unknown',
          existing?.last_seen ?? null,
          existing?.created_at ?? now,
          now,
        ),
    );
    return toPublic(this.getRow(id));
  }

  private getRow(id: string): NodeRow {
    const row = this.db.read((d) => d.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined);
    if (!row) throw new Error('节点不存在');
    return row;
  }

  async remove(id: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM nodes WHERE id = ?').run(id));
  }

  async check(id: string, dek: Buffer): Promise<{ ok: boolean; ms: number; status: string; error?: string }> {
    const row = this.getRow(id);
    if (!row.url) return { ok: false, ms: 0, status: 'unknown', error: '未配置节点 URL' };
    const start = Date.now();
    try {
      const token = row.token_encrypted ? decryptGcm(dek, row.token_encrypted, 'node.token') : '';
      const res = await fetch(`${row.url}/healthz`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(5000) });
      const ok = res.ok;
      await this.db.write((d) => d.prepare('UPDATE nodes SET status = ?, last_seen = ?, updated_at = ? WHERE id = ?').run(ok ? 'online' : 'offline', nowIso(), nowIso(), id));
      return { ok, ms: Date.now() - start, status: ok ? 'online' : 'offline', error: ok ? undefined : `HTTP ${res.status}` };
    } catch (err) {
      await this.db.write((d) => d.prepare('UPDATE nodes SET status = ?, updated_at = ? WHERE id = ?').run('offline', nowIso(), id));
      return { ok: false, ms: Date.now() - start, status: 'offline', error: (err as Error).message };
    }
  }
}
