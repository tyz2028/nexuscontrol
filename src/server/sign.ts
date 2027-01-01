import crypto from 'node:crypto';
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import { BUILTIN_TRUSTED_KEYS, TrustedKey } from './trusted-keys.js';

/** 键排序的规范 JSON（签名/验签统一序列化） */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

export function verifyEd25519(publicKeyB64: string, message: string | Buffer, signatureB64: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.isBuffer(message) ? message : Buffer.from(message), key, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

export function findTrustedKey(keyId: string, at: Date = new Date(), keys: TrustedKey[] = BUILTIN_TRUSTED_KEYS): TrustedKey | undefined {
  const key = keys.find((k) => k.keyId === keyId);
  if (!key) return undefined;
  if (key.notBefore && at < new Date(key.notBefore)) return undefined;
  if (key.notAfter && at > new Date(key.notAfter)) return undefined;
  return key;
}

export interface TarEntry {
  name: string;
  data: Buffer;
}

/** 极简 tar.gz 解包（仅普通文件与目录，防路径穿越与解压炸弹） */
export function extractTarGz(gz: Buffer, destDir: string): TarEntry[] {
  const raw = zlib.gunzipSync(gz, { maxOutputLength: 64 * 1024 * 1024 });
  const entries: TarEntry[] = [];
  let offset = 0;
  let total = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    offset += 512;
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 0x30);
    if (!Number.isFinite(size) || size < 0 || size > 16 * 1024 * 1024) throw new Error('tar 条目大小非法');
    const data = raw.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    total += size;
    if (total > 40 * 1024 * 1024) throw new Error('压缩包解压后体积超限');
    if (type === '5') continue;
    if (type !== '0' && type !== '\0') continue;
    const clean = path.posix.normalize(name).replace(/^(\.\.\/|\/)+/, '');
    if (!clean || clean.startsWith('..') || path.isAbsolute(clean)) continue;
    const full = path.join(destDir, clean);
    if (!full.startsWith(path.resolve(destDir))) continue;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    entries.push({ name: clean, data });
  }
  return entries;
}

/** 递归列出目录内文件相对路径（跳过 signature.json） */
export function listFiles(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...listFiles(path.join(dir, ent.name), rel));
    else if (ent.isFile() && rel !== 'signature.json') out.push(rel);
  }
  return out.sort();
}

export function hashFileTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const rel of listFiles(dir)) {
    files[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
  }
  return files;
}
