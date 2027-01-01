import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
let argon2HashRaw: ((pw: string, opts: Record<string, unknown>) => Promise<Uint8Array>) | null | undefined;

/** ADR-001: Argon2id, memory=64MiB, time=3, parallelism=4 */
export const KDF_PARAMS = {
  // @node-rs/argon2 使用数字枚举：Argon2d=0, Argon2i=1, Argon2id=2
  algorithm: 2,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
  outputLen: 32,
} as const;

export class CryptoError extends Error {
  constructor(
    public readonly code: 'BAD_PASSWORD' | 'BAD_CIPHERTEXT' | 'BAD_RECOVERY_CODE',
    message: string,
  ) {
    super(message);
    this.name = 'CryptoError';
  }
}

const b64 = (b: Buffer) => b.toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64');

export async function deriveKek(password: string, salt: Buffer): Promise<Buffer> {
  if (argon2HashRaw === undefined) {
    try {
      argon2HashRaw = req('@node-rs/argon2').hashRaw;
    } catch {
      argon2HashRaw = null;
    }
  }
  if (argon2HashRaw) {
    const out = await argon2HashRaw(password, { ...KDF_PARAMS, salt });
    return Buffer.from(out);
  }
  // 无原生 argon2 运行时（如内置 Node 虚拟机环境）回退 scrypt，同一数据目录内确定一致
  return crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

export function randomBytes(n: number): Buffer {
  return crypto.randomBytes(n);
}

/** AES-256-GCM 加密，返回紧凑文本 `v1.<keyVersion>.<iv>.<tag>.<ciphertext>` */
export function encryptGcm(key: Buffer, plaintext: string, keyVersion = 1, aad?: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${keyVersion}.${b64(iv)}.${b64(tag)}.${b64(ct)}`;
}

export function decryptGcm(key: Buffer, blob: string, aad?: string): string {
  const parts = blob.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') throw new CryptoError('BAD_CIPHERTEXT', '密文格式非法');
  const iv = unb64(parts[2]);
  const tag = unb64(parts[3]);
  const ct = unb64(parts[4]);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('BAD_CIPHERTEXT', '密文校验失败（密钥错误或数据被篡改）');
  }
}

export function keyVersionOf(blob: string): number {
  const parts = blob.split('.');
  const v = Number(parts[1]);
  if (parts[0] !== 'v1' || !Number.isInteger(v)) throw new CryptoError('BAD_CIPHERTEXT', '密文版本非法');
  return v;
}

/** 用 KEK 包裹 DEK（AES-256-GCM） */
export function wrapKey(kek: Buffer, dek: Buffer): string {
  return encryptGcm(kek, dek.toString('base64'), 1, 'nexus:wrap');
}

export function unwrapKey(kek: Buffer, wrapped: string): Buffer {
  try {
    return Buffer.from(decryptGcm(kek, wrapped, 'nexus:wrap'), 'base64');
  } catch {
    throw new CryptoError('BAD_PASSWORD', '主密码错误或数据被篡改');
  }
}

export function generateDek(): Buffer {
  return crypto.randomBytes(32);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function sha256Base64Url(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('base64url');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** 恢复密钥：18 字节 → base32 风格分组，避免混淆字符 */
export function generateRecoveryCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(20);
  let out = '';
  for (let i = 0; i < 20; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i % 5 === 4 && i < 19) out += '-';
  }
  return out;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function validatePasswordStrength(pw: string): string | null {
  if (typeof pw !== 'string' || pw.length < 10) return '主密码至少 10 位';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return '主密码需同时包含字母和数字';
  if (/^(.)\1+$/.test(pw)) return '主密码过于简单';
  return null;
}
