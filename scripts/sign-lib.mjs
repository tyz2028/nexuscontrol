// 插件签名与规范 JSON 工具（与服务端 src/server/sign.ts 保持完全一致的序列化规则）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const KEY_ID = process.env.NEXUS_KEY_ID || 'nexus-release-2027';

export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

export function listFiles(dir, base = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...listFiles(path.join(dir, ent.name), rel));
    else if (ent.isFile() && rel !== 'signature.json') out.push(rel);
  }
  return out.sort();
}

export function hashFileTree(dir) {
  const files = {};
  for (const rel of listFiles(dir)) {
    files[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
  }
  return files;
}

export function loadPrivateKey(text) {
  // 支持 base64(PKCS8 DER) 或原始 PEM
  const t = text.trim();
  if (t.includes('BEGIN PRIVATE KEY')) return crypto.createPrivateKey(t);
  return crypto.createPrivateKey({ key: Buffer.from(t, 'base64'), format: 'der', type: 'pkcs8' });
}

export function loadPublicKeyFromPrivate(privateKey) {
  return crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
}

export function signText(privateKey, text) {
  return crypto.sign(null, Buffer.from(text), privateKey).toString('base64');
}

export function manifestClean(manifest) {
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions.filter((p) => typeof p === 'string') : [];
  return { ...manifest, permissions };
}

export function signPluginDir(dir, privateKey) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  const clean = manifestClean(manifest);
  const payload = canonicalize({ manifest: clean, files: hashFileTree(dir) });
  return { keyId: KEY_ID, signature: signText(privateKey, payload) };
}
