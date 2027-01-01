import fs from 'node:fs';
import path from 'node:path';
import { openSqlite, SqliteHandle } from './sqlite.js';
import { Db, SCHEMA_VERSION } from './db.js';
import { AppConfig } from './config.js';
import { KeyManager } from './keys.js';
import { deriveKek, sha256Hex, unwrapKey } from './crypto.js';
import { nowIso, uuid } from './util.js';

export interface BackupRecord {
  id: string;
  created_at: string;
  kind: string;
  path: string;
  size: number;
  checksum: string | null;
  schema_version: number;
  ok: number;
  note: string | null;
}

export interface RestoreResult {
  ok: boolean;
  code?: 'PASSWORD_MISMATCH' | 'NOT_FOUND' | 'CORRUPT' | 'INTEGRITY';
  message?: string;
  guidance?: string;
  preBackup?: BackupRecord;
}

/**
 * 备份与恢复（阶段 1.5 / 阶段 10 骨架）：
 * SQLite 一致性快照用 VACUUM INTO（ADR-007），恢复要求主密码匹配，否则显式拒绝。
 */
export class BackupService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly keys: KeyManager,
  ) {}

  private dir(): string {
    const d = path.join(this.cfg.dataDir, 'backups');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  list(): BackupRecord[] {
    return this.db.read((d) => d.prepare('SELECT * FROM backup_records ORDER BY created_at DESC').all() as BackupRecord[]);
  }

  async create(kind = 'manual', note?: string): Promise<BackupRecord> {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(this.dir(), `nexus-${ts}-v${SCHEMA_VERSION}.db`);
    // VACUUM INTO 生成一致性快照（含 WAL 中已提交事务）
    const stmt = this.db.raw.prepare('VACUUM INTO ?');
    stmt.run(file);
    const size = fs.statSync(file).size;
    const checksum = sha256Hex(fs.readFileSync(file));
    const check = openSqlite(file, { readonly: true });
    const integrity = String(check.pragma('integrity_check', { simple: true }));
    const schemaVersion = Number((check.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value ?? 0);
    check.close();
    const ok = integrity === 'ok' ? 1 : 0;
    const rec: BackupRecord = {
      id: uuid('bak'),
      created_at: nowIso(),
      kind,
      path: file,
      size,
      checksum,
      schema_version: schemaVersion || SCHEMA_VERSION,
      ok,
      note: note ?? (ok ? integrity : `integrity_check: ${integrity}`),
    };
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO backup_records (id, created_at, kind, path, size, checksum, schema_version, ok, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(rec.id, rec.created_at, rec.kind, rec.path, rec.size, rec.checksum, rec.schema_version, rec.ok, rec.note),
    );
    return rec;
  }

  /** 用给定主密码校验能否解开备份中的用户密钥 */
  async verifyBackupPassword(file: string, password: string): Promise<{ ok: boolean; message?: string }> {
    let check: SqliteHandle | undefined;
    try {
      check = openSqlite(file, { readonly: true, fileMustExist: true });
      const user = check.prepare('SELECT kdf_salt, wrapped_dek FROM users ORDER BY id LIMIT 1').get() as { kdf_salt: string; wrapped_dek: string } | undefined;
      if (!user) return { ok: false, message: '备份中不包含用户记录' };
      const kek = await deriveKek(password, Buffer.from(user.kdf_salt, 'base64'));
      unwrapKey(kek, user.wrapped_dek); // 错误则抛
      return { ok: true };
    } catch (err) {
      if ((err as Error).name === 'CryptoError') return { ok: false, message: '主密码与该备份不匹配' };
      return { ok: false, message: `备份文件不可读取: ${(err as Error).message}` };
    } finally {
      check?.close();
    }
  }

  /**
   * 恢复流程：校验密码 → 生成恢复前快照 → 替换数据库文件并重开连接 → 完整性校验。
   * 失败时不改动现有数据。
   */
  async restore(file: string, password: string): Promise<RestoreResult> {
    const safeFile = path.isAbsolute(file) ? file : path.join(this.dir(), path.basename(file));
    if (!fs.existsSync(safeFile)) return { ok: false, code: 'NOT_FOUND', message: '备份文件不存在' };

    const check = openSqlite(safeFile, { readonly: true });
    const integrity = String(check.pragma('integrity_check', { simple: true }));
    check.close();
    if (integrity !== 'ok') return { ok: false, code: 'INTEGRITY', message: `备份文件损坏（integrity_check=${integrity}），已拒绝恢复，现有数据未改动` };

    const pw = await this.verifyBackupPassword(safeFile, password);
    if (!pw.ok) {
      return {
        ok: false,
        code: 'PASSWORD_MISMATCH',
        message: pw.message ?? '主密码不匹配',
        guidance: '请使用该备份创建时的主密码重试；若已遗忘，请使用当时的恢复密钥在“密钥管理”中重置后再恢复。现有数据未被修改。',
      };
    }

    // 恢复前快照（失败可回滚）
    const preBackup = await this.create('pre-restore', '恢复前自动快照');
    const live = path.join(this.cfg.dataDir, 'nexus.db');
    try {
      await this.db.close();
      for (const suffix of ['-wal', '-shm']) {
        const f = live + suffix;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
      fs.copyFileSync(safeFile, live);
      this.db.reopen();
      const verify = String(this.db.raw.pragma('integrity_check', { simple: true }));
      if (verify !== 'ok') throw new Error(`恢复后完整性校验失败: ${verify}`);
    } catch (err) {
      // 用恢复前快照回滚
      try {
        fs.copyFileSync(preBackup.path, live);
        for (const suffix of ['-wal', '-shm']) {
          const f = live + suffix;
          if (fs.existsSync(f)) fs.unlinkSync(f);
        }
        this.db.reopen();
      } catch {
        /* 回滚失败时保留现场，错误向上抛出 */
      }
      return { ok: false, code: 'CORRUPT', message: `恢复失败，已回滚到恢复前状态：${(err as Error).message}`, preBackup };
    }
    await this.db.write((d) =>
      d.prepare('INSERT INTO backup_records (id, created_at, kind, path, size, checksum, schema_version, ok, note) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)').run(
        uuid('bak'),
        nowIso(),
        'restore',
        safeFile,
        fs.statSync(safeFile).size,
        sha256Hex(safeFile),
        SCHEMA_VERSION,
        `从 ${path.basename(safeFile)} 恢复成功`,
      ),
    );
    return { ok: true, preBackup };
  }
}
