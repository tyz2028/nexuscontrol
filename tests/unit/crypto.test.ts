import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/server/db.js';
import { KeyManager } from '../../src/server/keys.js';
import { KDF_PARAMS, decryptGcm, encryptGcm } from '../../src/server/crypto.js';

let dir: string;
let db: Db;
let keys: KeyManager;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-crypto-'));
  db = new Db(dir);
  keys = new KeyManager(db);
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ADR-001 KDF 与密钥管理', () => {
  it('使用 Argon2id 参数 memory=64MiB time=3 parallelism=4', () => {
    expect(KDF_PARAMS.algorithm).toBe(2);
    expect(KDF_PARAMS.memoryCost).toBe(65536);
    expect(KDF_PARAMS.timeCost).toBe(3);
    expect(KDF_PARAMS.parallelism).toBe(4);
    expect(KDF_PARAMS.outputLen).toBe(32);
  });

  it('初始化后可用主密码解锁，错误密码被拒绝', async () => {
    const { recoveryCode } = await keys.initialize('CorrectHorse123');
    expect(recoveryCode).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const { dek } = await keys.unlock('CorrectHorse123');
    expect(dek.length).toBe(32);
    await expect(keys.unlock('WrongPassword999')).rejects.toThrow();
  });

  it('拒绝弱密码与重复初始化', async () => {
    await expect(keys.initialize('short1')).rejects.toThrow(/至少 10 位/);
    await expect(keys.initialize('alllettersonly')).rejects.toThrow(/字母和数字/);
    await keys.initialize('StrongPass123');
    await expect(keys.initialize('StrongPass456')).rejects.toThrow(/已初始化/);
  });

  it('改主密码：全部凭证密文被重新加密，旧密文/旧密码失效，耗时 < 5s', async () => {
    await keys.initialize('OldPass12345');
    const { dek, keyVersion } = await keys.unlock('OldPass12345');
    const creds = [];
    for (let i = 0; i < 40; i++) {
      const id = await keys.saveCredential(dek, keyVersion, { name: `c${i}`, kind: 'api_key', secret: `secret-value-${i}-${'x'.repeat(20)}` });
      creds.push({ id, before: (db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE id = ?').get(id)) as { ciphertext: string }).ciphertext });
    }
    const before = creds[0].before;
    const plainBefore = decryptGcm(dek, before);

    const res = await keys.changePassword('OldPass12345', 'NewPass67890');
    expect(res.reencrypted).toBe(40);
    expect(res.durationMs).toBeLessThan(5000);
    expect(res.keyVersion).toBe(2);
    expect(res.recoveryCode).toMatch(/^[A-Z2-9]{5}-/);

    const after = (db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE id = ?').get(creds[0].id)) as { ciphertext: string }).ciphertext;
    expect(after).not.toBe(before);
    // 旧 DEK 无法解密新密文
    expect(() => decryptGcm(dek, after)).toThrow();
    // 新 DEK 可解密全部凭证且内容一致
    const { dek: newDek, keyVersion: kv } = await keys.unlock('NewPass67890');
    expect(kv).toBe(2);
    for (let i = 0; i < creds.length; i++) {
      const row = db.read((d) => d.prepare('SELECT ciphertext, key_version FROM credentials WHERE id = ?').get(creds[i].id)) as { ciphertext: string; key_version: number };
      expect(row.key_version).toBe(2);
      expect(decryptGcm(newDek, row.ciphertext)).toBe(`secret-value-${i}-${'x'.repeat(20)}`);
    }
    expect(decryptGcm(newDek, after)).toBe(plainBefore);
    // 旧密码不可再解锁
    await expect(keys.unlock('OldPass12345')).rejects.toThrow();
  });

  it('主密码丢失可用恢复密钥重置并重新加密凭证', async () => {
    const { recoveryCode } = await keys.initialize('ForgottenPass123');
    const { dek, keyVersion } = await keys.unlock('ForgottenPass123');
    const id = await keys.saveCredential(dek, keyVersion, { name: 'openai', kind: 'api_key', secret: 'sk-live-abc' });

    await expect(keys.recover('AAAAA-BBBBB-CCCCC-DDDDD', 'NewPass12345')).rejects.toThrow();
    const res = await keys.recover(recoveryCode, 'NewPass12345');
    expect(res.reencrypted).toBe(1);
    expect(res.durationMs).toBeLessThan(5000);
    const { dek: newDek } = await keys.unlock('NewPass12345');
    expect(await keys.readCredential(newDek, id)).toBe('sk-live-abc');
    // 旧恢复密钥失效
    await expect(keys.recover(recoveryCode, 'AnotherPass123')).rejects.toThrow();
  });

  it('AES-256-GCM 篡改密文会校验失败', () => {
    const key = Buffer.alloc(32, 7);
    const blob = encryptGcm(key, 'hello-world', 1);
    const parts = blob.split('.');
    const tampered = [parts[0], parts[1], parts[2], parts[3], Buffer.from('tampered').toString('base64')].join('.');
    expect(() => decryptGcm(key, tampered)).toThrow();
    expect(decryptGcm(key, blob)).toBe('hello-world');
  });
});
