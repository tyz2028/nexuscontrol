import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';
import { BackupRecord } from './backup.js';

export interface BackupTarget {
  id: string;
  name: string;
  type: 'local' | 'webdav' | 's3';
  enabled: boolean;
  local?: { dir: string };
  webdav?: { url: string; username?: string; password?: string };
  s3?: { endpoint: string; bucket: string; region?: string; accessKey: string; secretKey: string; prefix?: string };
}

export interface TargetUploadResult {
  targetId: string;
  name: string;
  type: string;
  ok: boolean;
  location?: string;
  error?: string;
  ms: number;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sigv4Headers(opts: { method: string; url: URL; region: string; accessKey: string; secretKey: string; payloadHash: string; contentType?: string }): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: opts.url.host,
    'x-amz-content-sha256': opts.payloadHash,
    'x-amz-date': amzDate,
  };
  if (opts.contentType) headers['content-type'] = opts.contentType;
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((k) => `${k}:${headers[k].trim()}\n`)
    .join('');
  const canonicalRequest = [opts.method, opts.url.pathname, opts.url.search.replace(/^\?/, ''), canonicalHeaders, signedHeaders, opts.payloadHash].join('\n');
  const scope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const kDate = hmac(`AWS4${opts.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, opts.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** 多目标备份：本地目录 / WebDAV / S3 兼容对象存储（SigV4） */
export class BackupTargetService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
  ) {}

  list(mask = true): BackupTarget[] {
    const targets = parseJson<BackupTarget[]>(this.db.get('backup_targets'), []);
    if (!mask) return targets;
    return targets.map((t) => ({
      ...t,
      webdav: t.webdav ? { ...t.webdav, password: t.webdav.password ? '••••••' : undefined } : undefined,
      s3: t.s3 ? { ...t.s3, secretKey: t.s3.secretKey ? '••••••' : '' } : undefined,
    }));
  }

  private raw(): BackupTarget[] {
    return parseJson<BackupTarget[]>(this.db.get('backup_targets'), []);
  }

  async save(input: Partial<BackupTarget> & { id?: string }): Promise<BackupTarget> {
    const list = this.raw();
    const existing = input.id ? list.find((t) => t.id === input.id) : undefined;
    if (input.id && !existing) throw new Error('备份目标不存在');
    const type = input.type ?? existing?.type;
    if (!type || !['local', 'webdav', 's3'].includes(type)) throw new Error('备份目标类型仅支持 local / webdav / s3');
    const merged: BackupTarget = {
      id: existing?.id ?? input.id ?? uuid('tgt'),
      name: String(input.name ?? existing?.name ?? type),
      type,
      enabled: input.enabled === undefined ? (existing?.enabled ?? true) : Boolean(input.enabled),
      local: input.local ? { dir: String(input.local.dir) } : existing?.local,
      webdav: input.webdav
        ? {
            url: String(input.webdav.url).replace(/\/+$/, ''),
            username: input.webdav.username ?? existing?.webdav?.username,
            password: input.webdav.password && input.webdav.password !== '••••••' ? input.webdav.password : existing?.webdav?.password,
          }
        : existing?.webdav,
      s3: input.s3
        ? {
            endpoint: String(input.s3.endpoint).replace(/\/+$/, ''),
            bucket: String(input.s3.bucket),
            region: input.s3.region || 'us-east-1',
            accessKey: String(input.s3.accessKey ?? ''),
            secretKey: input.s3.secretKey && input.s3.secretKey !== '••••••' ? input.s3.secretKey : existing?.s3?.secretKey ?? '',
            prefix: input.s3.prefix ?? existing?.s3?.prefix ?? 'nexuscontrol/',
          }
        : existing?.s3,
    };
    if (merged.type === 'local' && !merged.local?.dir) throw new Error('本地备份目标需要目录路径');
    if (merged.type === 'webdav' && !merged.webdav?.url) throw new Error('WebDAV 目标需要 URL');
    if (merged.type === 's3' && (!merged.s3?.endpoint || !merged.s3.bucket)) throw new Error('S3 目标需要 endpoint 与 bucket');
    const idx = list.findIndex((t) => t.id === merged.id);
    if (idx >= 0) list[idx] = merged;
    else list.push(merged);
    await this.db.set('backup_targets', safeJson(list));
    return merged;
  }

  async remove(id: string): Promise<void> {
    const list = this.raw().filter((t) => t.id !== id);
    await this.db.set('backup_targets', safeJson(list));
  }

  private async uploadTo(target: BackupTarget, file: string, remoteName?: string): Promise<{ location: string }> {
    const filename = remoteName ?? path.basename(file);
    const data = fs.readFileSync(file);
    if (target.type === 'local') {
      const dir = String(target.local?.dir ?? '');
      if (!dir) throw new Error('未配置本地目录');
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, filename);
      fs.writeFileSync(dest, data);
      return { location: dest };
    }
    if (target.type === 'webdav') {
      const base = String(target.webdav?.url ?? '').replace(/\/+$/, '');
      if (!/^https?:\/\//.test(base)) throw new Error('WebDAV URL 非法');
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
      if (target.webdav?.username) headers.authorization = `Basic ${Buffer.from(`${target.webdav.username}:${target.webdav.password ?? ''}`).toString('base64')}`;
      const res = await fetch(`${base}/${encodeURIComponent(filename)}`, { method: 'PUT', headers, body: data, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`WebDAV 上传失败：HTTP ${res.status}`);
      return { location: `${base}/${filename}` };
    }
    if (target.type === 's3') {
      const s3 = target.s3!;
      if (!/^https?:\/\//.test(s3.endpoint)) throw new Error('S3 endpoint 非法');
      const prefix = (s3.prefix ?? '').replace(/^\/+/, '');
      const key = `${prefix}${filename}`;
      const url = new URL(`${s3.endpoint}/${encodeURIComponent(s3.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`);
      const payloadHash = crypto.createHash('sha256').update(data).digest('hex');
      const headers = sigv4Headers({ method: 'PUT', url, region: s3.region || 'us-east-1', accessKey: s3.accessKey, secretKey: s3.secretKey, payloadHash, contentType: 'application/octet-stream' });
      const res = await fetch(url, { method: 'PUT', headers, body: data, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`S3 上传失败：HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
      return { location: `${url.origin}/${s3.bucket}/${key}` };
    }
    throw new Error('未知备份目标类型');
  }

  async test(id: string): Promise<{ ok: boolean; location?: string; error?: string }> {
    const target = this.raw().find((t) => t.id === id);
    if (!target) throw new Error('备份目标不存在');
    const probe = path.join(this.cfg.dataDir, `probe-${Date.now()}.txt`);
    fs.writeFileSync(probe, `nexuscontrol backup probe ${nowIso()}\n`);
    try {
      const res = await this.uploadTo(target, probe, `nexuscontrol-probe-${Date.now()}.txt`);
      return { ok: true, location: res.location };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      fs.rmSync(probe, { force: true });
    }
  }

  async distribute(record: Pick<BackupRecord, 'path'> & { created_at?: string }): Promise<TargetUploadResult[]> {
    const results: TargetUploadResult[] = [];
    for (const t of this.raw().filter((x) => x.enabled)) {
      const start = Date.now();
      try {
        const res = await this.uploadTo(t, record.path);
        results.push({ targetId: t.id, name: t.name, type: t.type, ok: true, location: res.location, ms: Date.now() - start });
      } catch (err) {
        results.push({ targetId: t.id, name: t.name, type: t.type, ok: false, error: (err as Error).message, ms: Date.now() - start });
      }
    }
    return results;
  }
}
