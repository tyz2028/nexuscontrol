import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';
import { nowIso } from './util.js';
import { ModelGateway } from './gateway.js';

export const DEFAULT_OCTOPUS_SERVER = 'https://octoterm.si';
const LABEL_LOGIN = 'octopus-relay/1 login\n';
const LABEL_EMAIL_START = 'octopus-relay/1 email-start\n';
const LABEL_EMAIL_VERIFY = 'octopus-relay/1 email-verify\n';

interface OctopusState {
  serverUrl: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  account: Record<string, unknown>;
  updatedAt: string;
}

interface DeviceIdentityRecord {
  pkcs8: string;
  publicKey: string;
  createdAt: string;
}

function normalizeServer(raw?: string): string {
  const s = (raw || DEFAULT_OCTOPUS_SERVER).trim().replace(/\/+$/, '');
  const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'BAD_SERVER_URL', '仅支持 http/https 服务地址');
  return u.toString().replace(/\/+$/, '');
}

export class OctopusService {
  private cache: OctopusState | null = null;
  private loaded = false;
  private cachedToken: { token: string; at: number } | null = null;

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly gateway: ModelGateway,
  ) {
    gateway.setTokenResolver(async (provider) => {
      if (!provider.base_url.includes('/v1/ai/')) return undefined;
      if (!this.status().connected) return undefined;
      return this.validAccessToken();
    });
  }

  // ---------------- 本地密钥与加密存储（AES-256-GCM，密钥文件 0600） ----------------

  private localKey(): Buffer {
    const dir = path.join(this.cfg.dataDir, 'keys');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'octopus-local.key');
    if (fs.existsSync(file)) return fs.readFileSync(file);
    const key = crypto.randomBytes(32);
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  }

  private seal(value: unknown): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.localKey(), iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
  }

  private unseal<T>(payload: string | undefined): T | undefined {
    if (!payload) return undefined;
    try {
      const [v, iv, tag, data] = payload.split('.');
      if (v !== 'v1') return undefined;
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.localKey(), Buffer.from(iv, 'base64'));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      const dec = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
      return JSON.parse(dec.toString('utf8')) as T;
    } catch {
      return undefined;
    }
  }

  private loadState(): OctopusState | null {
    if (!this.loaded) {
      this.loaded = true;
      this.cache = this.unseal<OctopusState>(this.db.get('octopus_state_enc')) ?? null;
    }
    return this.cache;
  }

  private async saveState(st: OctopusState | null): Promise<void> {
    this.cache = st;
    this.loaded = true;
    this.cachedToken = null;
    if (st) await this.db.set('octopus_state_enc', this.seal(st));
    else await this.db.set('octopus_state_enc', '');
  }

  private async identity(): Promise<{ priv: crypto.KeyObject; publicKey: string; publicKeyDer: string }> {
    let rec = this.unseal<DeviceIdentityRecord>(this.db.get('octopus_device_enc'));
    if (!rec) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
      const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      const raw = spki.subarray(spki.length - 65);
      rec = { pkcs8: pkcs8.toString('base64'), publicKey: Buffer.from(raw).toString('base64'), createdAt: nowIso() };
      await this.db.set('octopus_device_enc', this.seal(rec));
    }
    const pkcs8Der = Buffer.from(rec.pkcs8, 'base64');
    const priv = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
    return { priv, publicKey: rec.publicKey, publicKeyDer: pkcs8Der.toString('base64') };
  }

  private async signB64(label: string, payload: string): Promise<string> {
    const id = await this.identity();
    return crypto
      .sign('sha256', Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from(payload, 'utf8')]), { key: id.priv, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
  }

  private async http(method: string, serverUrl: string, apiPath: string, body?: unknown, token?: string): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await fetch(`${serverUrl}${apiPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new HttpError(502, 'OCTOPUS_UNREACHABLE', `无法连接 Octopus 服务 ${serverUrl}：${(err as Error).message}`);
    }
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    return { status: res.status, data };
  }

  // ---------------- 登录方式 ----------------

  status() {
    const st = this.loadState();
    return {
      connected: Boolean(st?.refreshToken || st?.accessToken),
      serverUrl: st?.serverUrl ?? DEFAULT_OCTOPUS_SERVER,
      account: st?.account ?? null,
      expiresAt: st?.expiresAt ?? null,
      defaultServer: DEFAULT_OCTOPUS_SERVER,
    };
  }

  async serverMeta(serverUrlRaw?: string) {
    const serverUrl = normalizeServer(serverUrlRaw);
    const [info, config] = await Promise.all([
      this.http('GET', serverUrl, '/v1/info'),
      this.http('GET', serverUrl, '/api/config'),
    ]);
    return { serverUrl, info: info.data, authProviders: config.data?.providers ?? null };
  }

  async startDeviceLogin(serverUrlRaw?: string, deviceName?: string) {
    const serverUrl = normalizeServer(serverUrlRaw);
    const id = await this.identity();
    const { status, data } = await this.http('POST', serverUrl, '/v1/auth/device', {
      deviceName: (deviceName || 'NexusControl').slice(0, 64),
      kind: 'desktop',
      publicKey: id.publicKey,
      platform: 'Node.js',
      appVersion: '0.3.0',
    });
    if (status !== 200 || !data.deviceCode) {
      throw new HttpError(status === 429 ? 429 : 502, 'OCTOPUS_DEVICE_START_FAILED', `发起 Octopus 设备登录失败（HTTP ${status}）`);
    }
    return {
      serverUrl,
      deviceCode: data.deviceCode as string,
      userCode: String(data.userCode ?? ''),
      verificationUri: String(data.verificationUri ?? `${serverUrl}/device`),
      verificationUriComplete: String(data.verificationUriComplete ?? data.verificationUri ?? `${serverUrl}/device`),
      expiresIn: Number(data.expiresIn ?? 600),
      interval: Number(data.interval ?? 3),
    };
  }

  async pollDeviceLogin(serverUrlRaw: string | undefined, deviceCode: string) {
    const serverUrl = normalizeServer(serverUrlRaw);
    if (!deviceCode || deviceCode.length > 128) throw new HttpError(400, 'BAD_DEVICE_CODE', 'deviceCode 非法');
    const signature = await this.signB64(LABEL_LOGIN, deviceCode);
    const { status, data } = await this.http('POST', serverUrl, '/v1/auth/token', {
      grantType: 'device_code',
      deviceCode,
      signature,
    });
    if (status === 200 && data.accessToken) {
      await this.saveTokens(data, serverUrl);
      return { status: 'signed_in' as const, ...this.status() };
    }
    const codeMap: Record<string, string> = {
      authorization_pending: 'pending',
      slow_down: 'slow_down',
      access_denied: 'denied',
      expired_token: 'expired',
      device_limit: 'device_limit',
    };
    if (status === 429) return { status: 'slow_down' };
    const mapped = codeMap[data.error] ?? 'error';
    return { status: mapped, error: data.error ?? `HTTP ${status}` };
  }

  private async saveTokens(answer: any, serverUrl: string): Promise<void> {
    const prev = this.loadState();
    const expiresSec = Math.min(Math.max(Number(answer.expiresIn ?? 3600), 30), 7 * 86400);
    await this.saveState({
      serverUrl,
      accessToken: String(answer.accessToken),
      refreshToken: String(answer.refreshToken ?? prev?.refreshToken ?? ''),
      expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
      account: answer.account && typeof answer.account === 'object' ? answer.account : prev?.account ?? {},
      updatedAt: nowIso(),
    });
  }

  async startEmailLogin(input: { email: string; serverUrl?: string }) {
    const email = String(input.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'BAD_EMAIL', '请输入有效邮箱地址');
    const serverUrl = normalizeServer(input.serverUrl);
    const timestamp = Math.floor(Date.now() / 1000);
    const id = await this.identity();
    const signature = await this.signB64(LABEL_EMAIL_START, `${email}\n${timestamp}`);
    const { status, data } = await this.http('POST', serverUrl, '/v1/auth/email/start', {
      email,
      publicKey: id.publicKey,
      timestamp,
      signature,
    });
    if (status !== 200) {
      throw new HttpError(status === 429 ? 429 : 400, 'OCTOPUS_EMAIL_START_FAILED', `发送验证码失败：${data.error ?? `HTTP ${status}`}`);
    }
    return { ok: true, email, serverUrl, expiresIn: data.expiresIn ?? 600, resendIn: data.resendIn ?? 60 };
  }

  async verifyEmailLogin(input: { email: string; code: string; serverUrl?: string; deviceName?: string }) {
    const email = String(input.email ?? '').trim().toLowerCase();
    const code = String(input.code ?? '').trim();
    if (!email || !code) throw new HttpError(400, 'BAD_REQUEST', '请输入邮箱和验证码');
    const serverUrl = normalizeServer(input.serverUrl);
    const id = await this.identity();
    const signature = await this.signB64(LABEL_EMAIL_VERIFY, `${email}\n${code}`);
    const { status, data } = await this.http('POST', serverUrl, '/v1/auth/email/verify', {
      email,
      code,
      deviceName: (input.deviceName || 'NexusControl').slice(0, 64),
      kind: 'phone',
      publicKey: id.publicKey,
      signature,
      platform: 'Node.js',
      appVersion: '0.3.0',
    });
    if (status !== 200 || !data.accessToken) {
      throw new HttpError(400, 'OCTOPUS_EMAIL_VERIFY_FAILED', `邮箱登录失败：${data.error ?? `HTTP ${status}`}`);
    }
    await this.saveTokens(data, serverUrl);
    return this.status();
  }

  async startOAuthLogin(input: { provider: string; serverUrl?: string }) {
    const provider = String(input.provider ?? '').toLowerCase();
    if (!['github', 'google', 'apple'].includes(provider)) throw new HttpError(400, 'BAD_PROVIDER', '仅支持 github / google / apple');
    const serverUrl = normalizeServer(input.serverUrl);
    const id = await this.identity();
    const { status, data } = await this.http('POST', serverUrl, `/v1/auth/oauth/${encodeURIComponent(provider)}/start`, {
      deviceName: 'NexusControl',
      kind: 'phone',
      publicKey: id.publicKey,
      platform: 'Node.js',
      appVersion: '0.3.0',
    });
    if (status !== 200 || !data.deviceCode) {
      throw new HttpError(502, 'OCTOPUS_OAUTH_START_FAILED', `发起 OAuth 登录失败（HTTP ${status}）`);
    }
    return {
      serverUrl,
      deviceCode: String(data.deviceCode),
      authorizeUrl: String(data.authorizeUrl ?? ''),
      expiresIn: Number(data.expiresIn ?? 600),
      interval: Number(data.interval ?? 3),
    };
  }

  async importTokens(input: { accessToken: string; refreshToken?: string; serverUrl?: string }) {
    const accessToken = String(input.accessToken ?? '').trim();
    if (!accessToken) throw new HttpError(400, 'BAD_REQUEST', '缺少 accessToken');
    const serverUrl = normalizeServer(input.serverUrl);
    // 先验证 token 有效性
    const probe = await this.http('GET', serverUrl, '/v1/billing/summary', undefined, accessToken);
    if (probe.status === 401) throw new HttpError(401, 'OCTOPUS_TOKEN_INVALID', '提供的 accessToken 无效或已过期');
    await this.saveState({
      serverUrl,
      accessToken,
      refreshToken: String(input.refreshToken ?? '').trim(),
      expiresAt: new Date(Date.now() + 1800_000).toISOString(),
      account: {},
      updatedAt: nowIso(),
    });
    // 尝试用 refreshToken 轮换一次以拿到新 accessToken + 账号信息
    if (input.refreshToken) {
      try {
        await this.validAccessToken(true);
      } catch {
        /* 保留导入的 accessToken */
      }
    }
    return this.status();
  }

  async logout(): Promise<void> {
    const st = this.loadState();
    if (st?.refreshToken) {
      try {
        await this.http('POST', st.serverUrl, '/v1/auth/revoke', { refreshToken: st.refreshToken });
      } catch {
        /* 远端撤销失败也清理本地 */
      }
    }
    await this.saveState(null);
  }

  // ---------------- 自动刷新令牌与鉴权请求 ----------------

  async validAccessToken(forceRefresh = false): Promise<string> {
    const st = this.loadState();
    if (!st) throw new HttpError(401, 'OCTOPUS_NOT_CONNECTED', '尚未登录 Octopus 账号');
    if (!forceRefresh && st.accessToken && new Date(st.expiresAt).getTime() - Date.now() > 30_000) {
      if (this.cachedToken && this.cachedToken.token === st.accessToken && Date.now() - this.cachedToken.at < 60_000) {
        return st.accessToken;
      }
      this.cachedToken = { token: st.accessToken, at: Date.now() };
      return st.accessToken;
    }
    if (!st.refreshToken) throw new HttpError(401, 'OCTOPUS_NOT_CONNECTED', '缺少 refreshToken，请重新登录 Octopus');
    const { status, data } = await this.http('POST', st.serverUrl, '/v1/auth/token', {
      grantType: 'refresh_token',
      refreshToken: st.refreshToken,
    });
    if (status === 200 && data.accessToken) {
      await this.saveTokens(data, st.serverUrl);
      return String(data.accessToken);
    }
    if (status === 401 || data.error === 'invalid_grant') {
      await this.saveState(null);
      throw new HttpError(401, 'OCTOPUS_SESSION_EXPIRED', 'Octopus 登录已失效，请重新登录');
    }
    throw new HttpError(502, 'OCTOPUS_REFRESH_FAILED', `Octopus 令牌刷新失败（HTTP ${status}）`);
  }

  private async api(method: string, apiPath: string, body?: unknown, retry = true): Promise<any> {
    const st = this.loadState();
    if (!st) throw new HttpError(401, 'OCTOPUS_NOT_CONNECTED', '尚未登录 Octopus 账号');
    const token = await this.validAccessToken();
    const res = await this.http(method, st.serverUrl, apiPath, body, token);
    if (res.status === 401 && retry) {
      await this.validAccessToken(true);
      return this.api(method, apiPath, body, false);
    }
    if (res.status >= 400) {
      throw new HttpError(res.status === 429 ? 429 : res.status >= 500 ? 502 : res.status, 'OCTOPUS_API_ERROR', `Octopus 接口返回 HTTP ${res.status}：${res.data?.error ?? res.data?.message ?? ''}`);
    }
    return res.data;
  }

  // ---------------- 云主机与设备管理 ----------------

  async cloudOverview() {
    const st = this.loadState();
    const [machinesRes, plansRes, devicesRes] = await Promise.all([
      this.api('GET', '/v1/cloud/machines').catch((e) => ({ enabled: true, machines: [], error: (e as Error).message })),
      this.api('GET', '/v1/cloud/plans').catch(() => ({ enabled: true, plans: [] })),
      this.http('GET', st?.serverUrl ?? DEFAULT_OCTOPUS_SERVER, '/v1/devices', undefined, await this.validAccessToken())
        .then((r) => r.data)
        .catch(() => ({ devices: [] })),
    ]);
    return {
      enabled: machinesRes?.enabled !== false,
      machines: machinesRes?.machines ?? [],
      defaultBot: machinesRes?.defaultBot ?? null,
      plans: plansRes?.plans ?? [],
      devices: devicesRes?.devices ?? devicesRes ?? [],
    };
  }

  async createCloud(input: { name?: string; planId?: string; region?: string }) {
    const body: Record<string, string> = {};
    if (input.name) body.name = String(input.name).slice(0, 80);
    if (input.planId) body.planId = String(input.planId);
    if (input.region) body.region = String(input.region);
    return this.api('POST', '/v1/cloud/machines', body);
  }

  async cloudAction(id: string, action: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, 'BAD_ID', '机器 ID 非法');
    const enc = encodeURIComponent(id);
    if (action === 'start' || action === 'stop' || action === 'reset') {
      return this.api('POST', `/v1/cloud/machines/${enc}/${action}`, {});
    }
    if (action === 'delete') {
      return this.api('DELETE', `/v1/cloud/machines/${enc}`);
    }
    if (action === 'get') {
      return this.api('GET', `/v1/cloud/machines/${enc}`);
    }
    throw new HttpError(400, 'BAD_ACTION', '不支持的云主机操作');
  }

  async createPreview(id: string, port: number) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, 'BAD_ID', '机器 ID 非法');
    const p = Math.floor(Number(port));
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new HttpError(400, 'BAD_PORT', '预览端口需为 1-65535 的整数');
    const data = await this.api('POST', `/v1/cloud/machines/${encodeURIComponent(id)}/previews`, { port: p });
    return { machineId: data.machineId ?? id, port: data.port ?? p, url: data.url, expiresAt: data.expiresAt ?? null };
  }

  // ---------------- 额度池（钱包 + 积分批次 + 用量）与 AI 网关 ----------------

  async billing() {
    const [summary, batches, usage] = await Promise.all([
      this.api('GET', '/v1/billing/summary'),
      this.api('GET', '/v1/billing/batches?active=1').catch(() => []),
      this.api('GET', '/v1/usage/summary').catch(() => null),
    ]);
    return { summary, batches: Array.isArray(batches) ? batches : batches?.items ?? [], usage };
  }

  async aiModels(): Promise<string[]> {
    const st = this.loadState();
    const data = await this.api('GET', '/v1/ai/v1/models');
    const arr: any[] = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = arr.map((m) => String(m.id ?? m.modelId ?? m.name ?? m)).filter(Boolean);
    return { ids, raw: arr, serverUrl: st?.serverUrl ?? DEFAULT_OCTOPUS_SERVER } as unknown as string[];
  }

  async connectAiProvider(dek: Buffer, keyVersion: number, protocol: 'openai' | 'anthropic' = 'openai') {
    const token = await this.validAccessToken();
    const st = this.loadState();
    const serverUrl = st?.serverUrl ?? DEFAULT_OCTOPUS_SERVER;
    let models: string[] = [];
    try {
      const res: any = await this.aiModels();
      models = (res.ids ?? []) as string[];
    } catch {
      models = [];
    }
    if (!models.length) models = ['claude-sonnet-4-6', 'deepseek-v4.1-flash'];
    const baseUrl = protocol === 'anthropic' ? `${serverUrl}/v1/ai` : `${serverUrl}/v1/ai/v1`;
    const provider = await this.gateway.addProvider(
      {
        name: protocol === 'anthropic' ? 'octopus-ai-anthropic' : 'octopus-ai',
        label: protocol === 'anthropic' ? 'Octopus AI（Messages）' : 'Octopus AI（章鱼终端）',
        protocol,
        baseUrl,
        models,
        apiKey: token,
      },
      dek,
      keyVersion,
    );
    return { provider, modelCount: models.length };
  }
}
