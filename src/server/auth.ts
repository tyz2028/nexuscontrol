import { Db } from './db.js';
import { AppConfig } from './config.js';
import { KeyManager } from './keys.js';
import { randomToken, sha256Base64Url, CryptoError } from './crypto.js';
import { nowIso, uuid } from './util.js';
import { HttpError } from './http.js';

export interface SessionInfo {
  userId: number;
  sessionId: string;
  kind: 'session' | 'device';
  label?: string;
  expiresAt: string;
}

const DEVICE_CODE_TTL_MS = 10 * 60_000;
const DEVICE_POLL_INTERVAL_MS = 2000;

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly keys: KeyManager,
    private readonly cfg: AppConfig,
  ) {}

  isInitialized(): boolean {
    return this.keys.hasUser();
  }

  async setup(password: string): Promise<{ recoveryCode: string }> {
    if (this.isInitialized()) throw new HttpError(409, 'ALREADY_INITIALIZED', '系统已初始化，请直接登录');
    const res = await this.keys.initialize(password);
    return { recoveryCode: res.recoveryCode };
  }

  /** 初始化引导：优先 NEXUS_ADMIN_PASSWORD，否则默认 root/123456（可配置关闭） */
  async ensureBootstrap(): Promise<{ created: boolean; recoveryCode?: string; source?: 'env' | 'default' }> {
    if (this.isInitialized()) return { created: false };
    if (this.cfg.adminPassword) {
      const res = await this.keys.initialize(this.cfg.adminPassword, this.cfg.adminUser || 'root');
      await this.db.set('default_credentials', '0');
      return { created: true, recoveryCode: res.recoveryCode, source: 'env' };
    }
    if (this.cfg.defaultCredentials !== false) {
      const res = await this.keys.initialize('123456', 'root', true);
      await this.db.set('default_credentials', '1');
      return { created: true, recoveryCode: res.recoveryCode, source: 'default' };
    }
    return { created: false };
  }

  isDefaultCredentials(): boolean {
    return this.db.get('default_credentials') === '1';
  }

  private ttlMs(): number {
    return this.cfg.sessionTtlHours * 3600_000;
  }

  async createSession(userId: number, label?: string): Promise<{ token: string; expiresAt: string; sessionId: string }> {
    const token = randomToken(32);
    const sessionId = uuid('sess');
    const now = Date.now();
    const expiresAt = new Date(now + this.ttlMs()).toISOString();
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO auth_sessions (id, user_id, token_hash, label, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sessionId, userId, sha256Base64Url(token), label ?? 'web', new Date(now).toISOString(), expiresAt, new Date(now).toISOString()),
    );
    return { token, expiresAt, sessionId };
  }

  async login(password: string, label = 'web', username?: string): Promise<{ token: string; expiresAt: string; userId: number }> {
    if (username) {
      const u = this.keys.getUser();
      if (!u || u.username !== username) throw new CryptoError('BAD_PASSWORD', '用户名或密码错误');
    }
    const { userId } = await this.keys.unlock(password); // 密码错误抛 CryptoError
    const s = await this.createSession(userId, label);
    return { token: s.token, expiresAt: s.expiresAt, userId };
  }

  validate(token: string | undefined): SessionInfo | undefined {
    if (!token) return undefined;
    const hash = sha256Base64Url(token);
    const now = nowIso();
    const s = this.db.read((d) => d.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?').get(hash) as { id: string; user_id: number; expires_at: string; revoked_at: string | null; label: string } | undefined);
    if (s && !s.revoked_at && s.expires_at > now) {
      this.db.raw.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(now, s.id);
      return { userId: s.user_id, sessionId: s.id, kind: 'session', label: s.label, expiresAt: s.expires_at };
    }
    const dev = this.db.read((d) => d.prepare("SELECT * FROM device_auth WHERE access_token_hash = ? AND status = 'authorized'").get(hash) as { id: string; user_id: number; expires_at: string; client_name: string } | undefined);
    if (dev) {
      return { userId: dev.user_id, sessionId: dev.id, kind: 'device', label: dev.client_name, expiresAt: dev.expires_at };
    }
    return undefined;
  }

  async logout(sessionId: string): Promise<void> {
    await this.db.write((d) => d.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?').run(nowIso(), sessionId));
  }

  async revokeAllSessions(userId: number, exceptSessionId?: string): Promise<number> {
    return this.db.write((d) => {
      const now = nowIso();
      if (exceptSessionId) return d.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL').run(now, userId, exceptSessionId).changes;
      return d.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId).changes;
    });
  }

  listSessions(userId: number) {
    return this.db.read((d) =>
      d.prepare('SELECT id, label, created_at, expires_at, revoked_at, last_seen_at FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC').all(userId) as Record<string, unknown>[],
    );
  }

  // ---------------- 终端设备授权（OAuth 2.0 Device Authorization Grant 风格，阶段 8） ----------------

  async startDeviceAuth(clientName: string): Promise<{ device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number }> {
    const deviceCode = randomToken(32);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = randomToken(8);
    let userCode = '';
    for (let i = 0; i < 8; i++) {
      const c = bytes.charCodeAt(i % bytes.length) % alphabet.length;
      userCode += alphabet[c];
      if (i === 3) userCode += '-';
    }
    const now = Date.now();
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO device_auth (id, user_code, device_code_hash, client_name, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uuid('dev'), userCode, sha256Base64Url(deviceCode), clientName.slice(0, 80) || 'terminal', 'pending', new Date(now).toISOString(), new Date(now + DEVICE_CODE_TTL_MS).toISOString()),
    );
    return { device_code: deviceCode, user_code: userCode, verification_uri: '/device', expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000), interval: 2 };
  }

  async approveDevice(userCode: string, userId: number): Promise<{ ok: boolean }> {
    const code = userCode.trim().toUpperCase();
    const row = this.db.read((d) => d.prepare("SELECT * FROM device_auth WHERE user_code = ? AND status = 'pending'").get(code) as { id: string; expires_at: string } | undefined);
    if (!row) throw new HttpError(404, 'DEVICE_CODE_NOT_FOUND', '授权码不存在或已使用');
    if (row.expires_at < nowIso()) throw new HttpError(410, 'EXPIRED', '授权码已过期，请在终端重新发起');
    await this.db.write((d) => d.prepare("UPDATE device_auth SET status = 'approved', user_id = ?, approved_at = ? WHERE id = ?").run(userId, nowIso(), row.id));
    return { ok: true };
  }

  async denyDevice(userCode: string): Promise<void> {
    await this.db.write((d) => d.prepare("UPDATE device_auth SET status = 'denied' WHERE user_code = ? AND status = 'pending'").run(userCode.trim().toUpperCase()));
  }

  /** 设备轮询：pending / slow_down / expired / denied / authorized(返回一次性 access_token) */
  async pollDevice(deviceCode: string): Promise<{ status: 'pending' | 'approved_pending' | 'slow_down' | 'expired' | 'denied' | 'authorized'; access_token?: string; expires_in?: number; error?: string }> {
    const hash = sha256Base64Url(deviceCode);
    const row = this.db.read((d) => d.prepare('SELECT * FROM device_auth WHERE device_code_hash = ?').get(hash) as { id: string; status: string; expires_at: string; user_id: number | null; client_name: string; last_polled_at: string | null; access_token_hash: string | null } | undefined);
    if (!row) return { status: 'expired', error: 'invalid_grant' };
    const now = Date.now();
    if (row.last_polled_at && now - new Date(row.last_polled_at).getTime() < DEVICE_POLL_INTERVAL_MS) {
      return { status: 'slow_down', error: 'slow_down' };
    }
    await this.db.write((d) => d.prepare('UPDATE device_auth SET last_polled_at = ? WHERE id = ?').run(new Date(now).toISOString(), row.id));
    if (row.status === 'denied') return { status: 'denied', error: 'access_denied' };
    if (row.expires_at < new Date(now).toISOString()) return { status: 'expired', error: 'expired_token' };
    if (row.status === 'pending') return { status: 'pending', error: 'authorization_pending' };
    if (row.status === 'approved' && row.user_id) {
      const token = randomToken(32);
      const expiresAt = new Date(now + this.ttlMs()).toISOString();
      await this.db.write((d) => {
        d.prepare("UPDATE device_auth SET status = 'authorized', access_token_hash = ?, expires_at = ? WHERE id = ?").run(sha256Base64Url(token), expiresAt, row.id);
      });
      return { status: 'authorized', access_token: token, expires_in: Math.floor(this.ttlMs() / 1000) };
    }
    return { status: 'expired', error: 'invalid_grant' };
  }

  listDevices() {
    return this.db.read((d) => d.prepare('SELECT id, user_code, client_name, status, created_at, expires_at, approved_at FROM device_auth ORDER BY created_at DESC LIMIT 50').all() as Record<string, unknown>[]);
  }

  async revokeDevice(id: string): Promise<void> {
    await this.db.write((d) => d.prepare("UPDATE device_auth SET status = 'revoked', access_token_hash = NULL WHERE id = ?").run(id));
  }

  // ---------------- 主密码修改 / 恢复（阶段 1.5） ----------------

  async changePassword(oldPassword: string, newPassword: string): Promise<{ durationMs: number; reencrypted: number; recoveryCode: string; keyVersion: number }> {
    const res = await this.keys.changePassword(oldPassword, newPassword);
    await this.db.set('default_credentials', '0');
    return res;
  }

  async recover(recoveryCode: string, newPassword: string): Promise<{ durationMs: number; reencrypted: number; recoveryCode: string; keyVersion: number }> {
    const res = await this.keys.recover(recoveryCode, newPassword);
    await this.db.set('default_credentials', '0');
    return res;
  }
}
