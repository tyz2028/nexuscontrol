import { Db } from './db.js';
import {
  CryptoError,
  decryptGcm,
  deriveKek,
  encryptGcm,
  generateDek,
  generateRecoveryCode,
  keyVersionOf,
  randomBytes,
  unwrapKey,
  validatePasswordStrength,
  wrapKey,
} from './crypto.js';
import { nowIso, uuid } from './util.js';

export interface UserRow {
  id: number;
  username: string;
  kdf_salt: string;
  wrapped_dek: string;
  recovery_wrapped_dek: string | null;
  key_version: number;
  password_changed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RekeyResult {
  durationMs: number;
  reencrypted: number;
  recoveryCode: string;
  keyVersion: number;
}

/**
 * 密钥管理（阶段 1.5）。
 * 主密码 --Argon2id--> KEK --AES-GCM--> 包裹 DEK --AES-GCM--> 凭证密文。
 * 改密流程重新生成 DEK 并重新加密全部凭证密文（ADR-001）。
 */
export class KeyManager {
  constructor(private readonly db: Db) {}

  hasUser(): boolean {
    const row = this.db.read((d) => d.prepare('SELECT COUNT(*) c FROM users').get() as { c: number });
    return row.c > 0;
  }

  getUser(): UserRow | undefined {
    return this.db.read((d) => d.prepare('SELECT * FROM users ORDER BY id LIMIT 1').get() as UserRow | undefined);
  }

  async initialize(password: string, username = 'admin', allowWeakBootstrap = false): Promise<{ recoveryCode: string; userId: number }> {
    const weak = allowWeakBootstrap ? null : validatePasswordStrength(password);
    if (weak) throw new Error(weak);
    if (this.hasUser()) throw new Error('系统已初始化，禁止重复设置');

    const salt = randomBytes(16);
    const kek = await deriveKek(password, salt);
    const dek = generateDek();
    const recoveryCode = generateRecoveryCode();
    const recoverySalt = randomBytes(16);
    const recoveryKek = await deriveKek(recoveryCode, recoverySalt);

    const now = nowIso();
    const userId = await this.db.write((d) => {
      const info = d
        .prepare(
          `INSERT INTO users (username, kdf_salt, wrapped_dek, recovery_wrapped_dek, key_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(username, salt.toString('base64'), wrapKey(kek, dek), `${recoverySalt.toString('base64')}:${wrapKey(recoveryKek, dek)}`, now, now);
      return Number(info.lastInsertRowid);
    });
    return { recoveryCode, userId };
  }

  async changeUsername(newUsername: string): Promise<void> {
    const clean = String(newUsername ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(clean)) throw new Error('用户名需为 1-32 位字母、数字、点、下划线或短横线');
    const user = this.getUser();
    if (!user) throw new Error('系统尚未初始化');
    await this.db.write((d) => {
      d.prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?').run(clean, nowIso(), user.id);
    });
  }

  /** 用主密码解出 DEK；失败抛 BAD_PASSWORD */
  async unlock(password: string): Promise<{ dek: Buffer; keyVersion: number; userId: number }> {
    const user = this.getUser();
    if (!user) throw new CryptoError('BAD_PASSWORD', '系统尚未初始化');
    const kek = await deriveKek(password, Buffer.from(user.kdf_salt, 'base64'));
    const dek = unwrapKey(kek, user.wrapped_dek);
    return { dek, keyVersion: user.key_version, userId: user.id };
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<RekeyResult> {
    const weak = validatePasswordStrength(newPassword);
    if (weak) throw new Error(weak);
    const user = this.getUser();
    if (!user) throw new Error('系统尚未初始化');
    const oldKek = await deriveKek(oldPassword, Buffer.from(user.kdf_salt, 'base64'));
    const oldDek = unwrapKey(oldKek, user.wrapped_dek); // 旧密码错误在此抛出

    const started = process.hrtime.bigint();
    const newSalt = randomBytes(16);
    const newKek = await deriveKek(newPassword, newSalt);
    const newDek = generateDek();
    const newVersion = user.key_version + 1;
    const recoveryCode = generateRecoveryCode();
    const recoverySalt = randomBytes(16);
    const recoveryKek = await deriveKek(recoveryCode, recoverySalt);

    const reencrypted = await this.reencryptAll(oldDek, newDek, newVersion, () => {
      const now = nowIso();
      this.db.raw
        .prepare(
          `UPDATE users SET kdf_salt = ?, wrapped_dek = ?, recovery_wrapped_dek = ?, key_version = ?,
           password_changed_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(newSalt.toString('base64'), wrapKey(newKek, newDek), `${recoverySalt.toString('base64')}:${wrapKey(recoveryKek, newDek)}`, newVersion, now, now, user.id);
    });
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    return { durationMs, reencrypted, recoveryCode, keyVersion: newVersion };
  }

  /** 主密码丢失：用恢复密钥重置密码（同样重新加密全部密文） */
  async recover(recoveryCode: string, newPassword: string): Promise<RekeyResult> {
    const weak = validatePasswordStrength(newPassword);
    if (weak) throw new Error(weak);
    const user = this.getUser();
    if (!user || !user.recovery_wrapped_dek) throw new CryptoError('BAD_RECOVERY_CODE', '未配置恢复密钥');
    const [saltB64, wrapped] = user.recovery_wrapped_dek.split(':');
    let oldDek: Buffer;
    try {
      const recoveryKek = await deriveKek(recoveryCode.trim().toUpperCase(), Buffer.from(saltB64, 'base64'));
      oldDek = unwrapKey(recoveryKek, wrapped);
    } catch {
      throw new CryptoError('BAD_RECOVERY_CODE', '恢复密钥不正确');
    }
    const started = process.hrtime.bigint();
    const newSalt = randomBytes(16);
    const newKek = await deriveKek(newPassword, newSalt);
    const newDek = generateDek();
    const newVersion = user.key_version + 1;
    const nextRecovery = generateRecoveryCode();
    const recoverySalt = randomBytes(16);
    const recoveryKek = await deriveKek(nextRecovery, recoverySalt);
    const reencrypted = await this.reencryptAll(oldDek, newDek, newVersion, () => {
      const now = nowIso();
      this.db.raw
        .prepare(
          `UPDATE users SET kdf_salt = ?, wrapped_dek = ?, recovery_wrapped_dek = ?, key_version = ?,
           password_changed_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(newSalt.toString('base64'), wrapKey(newKek, newDek), `${recoverySalt.toString('base64')}:${wrapKey(recoveryKek, newDek)}`, newVersion, now, now, user.id);
    });
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    return { durationMs, reencrypted, recoveryCode: nextRecovery, keyVersion: newVersion };
  }

  /**
   * 在单个事务中重新加密全部 credentials 密文并更新用户密钥包裹。
   * 注意：better-sqlite3 事务内不能 await，因此先解出所有明文（CPU 同步），再一次性事务写入。
   */
  private async reencryptAll(oldDek: Buffer, newDek: Buffer, newVersion: number, updateUser: () => void): Promise<number> {
    const rows = this.db.read((d) => d.prepare('SELECT id, ciphertext FROM credentials').all() as { id: string; ciphertext: string }[]);
    const reencrypted = rows.map((row) => {
      const plain = decryptGcm(oldDek, row.ciphertext);
      return { id: row.id, ciphertext: encryptGcm(newDek, plain, newVersion) };
    });
    await this.db.write((d) => {
      const stmt = d.prepare('UPDATE credentials SET ciphertext = ?, key_version = ?, updated_at = ? WHERE id = ?');
      const now = nowIso();
      for (const r of reencrypted) stmt.run(r.ciphertext, newVersion, now, r.id);
      updateUser();
    });
    return reencrypted.length;
  }

  // ---- 凭证加密便捷方法 ----

  encryptSecret(dek: Buffer, keyVersion: number, plaintext: string): string {
    return encryptGcm(dek, plaintext, keyVersion);
  }

  decryptSecret(dek: Buffer, blob: string): string {
    return decryptGcm(dek, blob);
  }

  async saveCredential(dek: Buffer, keyVersion: number, input: { name: string; kind: string; provider?: string; secret: string }): Promise<string> {
    const id = uuid('cred');
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO credentials (id, name, kind, provider, ciphertext, key_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.name, input.kind, input.provider ?? null, this.encryptSecret(dek, keyVersion, input.secret), keyVersion, now, now),
    );
    return id;
  }

  async readCredential(dek: Buffer, credentialId: string): Promise<string | undefined> {
    const row = this.db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE id = ?').get(credentialId) as { ciphertext: string } | undefined);
    if (!row) return undefined;
    return decryptGcm(dek, row.ciphertext);
  }
}

export { keyVersionOf };
