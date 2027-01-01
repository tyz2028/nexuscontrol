import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppConfig, loadConfig, publicConfig } from './config.js';
import { Db } from './db.js';
import { EventBus } from './events.js';
import { Faults } from './fault.js';
import { KeyManager } from './keys.js';
import { CryptoError } from './crypto.js';
import { AuditService } from './audit.js';
import { AuthService } from './auth.js';
import { TaskService, StateError } from './state.js';
import { NotificationService } from './notifier.js';
import { PromptService, PromptValidationError } from './prompts.js';
import { TranslationService, TranslateRequest } from './translate.js';
import { ModelGateway, GatewayError, ModelRoute, ThinkingDepth } from './gateway.js';
import { PermissionService, PermissionError } from './permissions.js';
import { Orchestrator, Persona } from './orchestrator.js';
import { UIService } from './uiconfig.js';

/** 服务版本号：直接读取 package.json，发布流水线 bump 版本后自动生效（/healthz、/api/auth/status） */
const SERVICE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
import { BackupService } from './backup.js';
import { collectMetrics } from './metrics.js';
import { SchedulerService } from './scheduler.js';
import { CheckinService } from './checkins.js';
import { probeServer } from './probe.js';
import { Ingress } from './ingress.js';
import { Router, Ctx, HttpError, readBody } from './http.js';
import { nowIso, parseJson, uuid } from './util.js';
import { sha256Hex } from './crypto.js';
import { PluginService, PluginSecurityMode } from './plugins.js';
import { TunnelService } from './tunnel.js';
import { SshService } from './ssh.js';
import { NodeService } from './nodes.js';
import { ConnectorService } from './connectors.js';
import { AlertService, BudgetService } from './alerts.js';
import { RetentionService } from './retention.js';
import { BackupTargetService } from './backup-targets.js';
import { TerminalService } from './terminal.js';
import { collectDiagnostics } from './diagnostics.js';
import { OctopusService } from './octopus.js';
import { QuotaPoolService } from './quota.js';
import { ExternalGateway } from './gateway-external.js';
import { listPresets } from './providers-presets.js';
import { AgentTakeoverService } from './agent-takeover.js';
import { AgentRunnerService } from './agent-runner.js';
import { SkillService, SKILL_TARGETS } from './skills.js';
import { BotService } from './bots.js';
import { GitHubService } from './github.js';
import { getAgentSpec } from './agent-catalog.js';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface VaultEntry {
  dek: Buffer;
  keyVersion: number;
}

export interface AppOptions extends Partial<AppConfig> {
  env?: NodeJS.ProcessEnv;
  webDir?: string;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function logLine(fields: Record<string, unknown>): void {
  if (process.env.NEXUS_LOG_SILENT === '1') return;
  process.stdout.write(JSON.stringify({ ts: nowIso(), ...fields }) + '\n');
}

export interface App {
  cfg: AppConfig;
  db: Db;
  bus: EventBus;
  keys: KeyManager;
  auth: AuthService;
  audit: AuditService;
  tasks: TaskService;
  notifier: NotificationService;
  prompts: PromptService;
  translate: TranslationService;
  gateway: ModelGateway;
  permissions: PermissionService;
  orchestrator: Orchestrator;
  ui: UIService;
  backup: BackupService;
  scheduler: SchedulerService;
  checkins: CheckinService;
  ingress: Ingress;
  plugins: PluginService;
  tunnel: TunnelService;
  ssh: SshService;
  nodes: NodeService;
  connectors: ConnectorService;
  alerts: AlertService;
  budget: BudgetService;
  retention: RetentionService;
  backupTargets: BackupTargetService;
  terminal: TerminalService;
  octopus: OctopusService;
  quotaPool: QuotaPoolService;
  externalGateway: ExternalGateway;
  takeover: AgentTakeoverService;
  agentRunner: AgentRunnerService;
  skills: SkillService;
  bots: BotService;
  github: GitHubService;
  startedAt: number;
  vault: Map<number, VaultEntry>;
  server: http.Server;
  port: () => number;
  start: () => Promise<{ port: number; url: string }>;
  close: () => Promise<void>;
  /** 测试辅助：注入一次故障（运行时） */
  setFault: (name: string, enabled: boolean) => void;
}

export async function createApp(options: AppOptions = {}): Promise<App> {
  const cfg: AppConfig = { ...loadConfig(options.env ?? process.env), ...stripUndefined(options), faults: options.faults ?? loadConfig(options.env ?? process.env).faults };
  const webDir = options.webDir ?? path.resolve(__dirname, '../web');

  const db = new Db(cfg.dataDir);
  const bus = new EventBus();
  const faults = new Faults(cfg);
  const keys = new KeyManager(db);
  const auth = new AuthService(db, keys, cfg);
  const audit = new AuditService(db);
  const tasks = new TaskService(db, bus);
  const notifier = new NotificationService(db, bus, faults, cfg.retryBaseMs);
  const prompts = new PromptService(db);
  const translate = new TranslationService(cfg, faults);
  const gateway = new ModelGateway(db, cfg, faults, keys);
  const permissions = new PermissionService(db);
  const orchestrator = new Orchestrator(db, tasks, gateway, permissions, prompts, faults, bus);
  const ui = new UIService(db, cfg);
  const backup = new BackupService(db, cfg, keys);
  const scheduler = new SchedulerService(db, tasks, orchestrator, notifier, bus);
  const checkins = new CheckinService(db);
  const ingress = new Ingress(cfg);
  const plugins = new PluginService(db, cfg, ui);
  const tunnel = new TunnelService(db, cfg, bus, faults, () => app.port());
  const ssh = new SshService(db);
  const nodes = new NodeService(db);
  const connectors = new ConnectorService(db);
  const alerts = new AlertService(db, notifier);
  const budget = new BudgetService(db, alerts);
  const retention = new RetentionService(db, cfg, backup);
  const backupTargets = new BackupTargetService(db, cfg);
  const startedAt = Date.now();
  const terminal = new TerminalService(db, cfg, bus, (token) => auth.validate(token));
  const octopus = new OctopusService(db, cfg, gateway);
  const quotaPool = new QuotaPoolService(db, gateway, octopus);
  const externalGateway = new ExternalGateway(db, cfg, gateway, auth, () => {
    const first = vault.entries().next().value as [number, VaultEntry] | undefined;
    return first ? { userId: first[0], dek: first[1].dek } : undefined;
  });
  const vault = new Map<number, VaultEntry>();
  const getFirstVault = () => {
    const first = vault.entries().next().value as [number, VaultEntry] | undefined;
    return first ? { userId: first[0], dek: first[1].dek, keyVersion: first[1].keyVersion } : undefined;
  };
  const takeover = new AgentTakeoverService(db, cfg, gateway, externalGateway, keys, getFirstVault, () => app.port() || cfg.port);
  const agentRunner = new AgentRunnerService(cfg, takeover);
  const skills = new SkillService(db, cfg);
  const bots = new BotService({ db, cfg, gateway, runner: agentRunner, takeover, skills, getDek: () => getFirstVault()?.dek });
  const github = new GitHubService({
    db, cfg, keys,
    getDek: () => getFirstVault()?.dek,
    getKeyVersion: () => getFirstVault()?.keyVersion || 1,
    triggerBot: (botId, prompt) => bots.sendMessage(botId, prompt, { force: true }),
  });
  const installJobs = new Map<string, { id: string; agentId: string; command: string; status: string; output: string; startedAt: string; finishedAt: string | null }>();

  // ---- 初始化：渠道注册、种子数据、崩溃恢复 ----
  notifier.registerChannel('inapp');
  notifier.registerChannel('webhook', async (payload, meta) => {
    const url = String(meta.url ?? db.get('webhook_url') ?? '');
    if (!url) throw new Error('未配置 webhook 地址');
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`webhook 返回 HTTP ${res.status}`);
  });
  notifier.registerChannel('email');
  notifier.registerChannel('telegram', async (payload, meta) => {
    const token = String(meta.token ?? db.get('notify_telegram_token') ?? '');
    const chat = String(meta.chatId ?? db.get('notify_telegram_chat') ?? '');
    if (!token || !chat) throw new Error('未配置 Telegram Bot Token 或 Chat ID');
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `[${payload.level}] ${payload.title}\n${payload.body}` }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Telegram 返回 HTTP ${res.status}`);
  });
  notifier.registerChannel('feishu', async (payload, meta) => {
    const url = String(meta.url ?? db.get('notify_feishu_webhook') ?? '');
    if (!url) throw new Error('未配置飞书机器人 Webhook');
    if (!/^https:\/\//.test(url)) throw new Error('飞书 Webhook 必须为 HTTPS');
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: `[${payload.level}] ${payload.title}\n${payload.body}` } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`飞书返回 HTTP ${res.status}`);
  });
  notifier.start();

  await ui.seed();
  await checkins.seed();
  await scheduler.seed();
  if (!db.get('webhook_secret')) await db.set('webhook_secret', uuid('whsec'));
  if (!db.get('webhook_url')) await db.set('webhook_url', '');

  const bootstrap = await auth.ensureBootstrap();
  if (auth.isDefaultCredentials()) {
    // 默认凭据引导阶段自动解锁 DEK 内存，使外部网关与插件开箱可用
    try {
      const u = await keys.unlock('123456');
      vault.set(u.userId, { dek: u.dek, keyVersion: u.keyVersion });
    } catch {
      /* ignore */
    }
  }
  if (bootstrap.created) {
    await audit.log({ actor: 'system', action: 'auth.bootstrap', resource: 'user', meta: { source: bootstrap.source === 'env' ? 'NEXUS_ADMIN_PASSWORD' : 'default_credentials' } });
  }

  const recoveryReport = await tasks.recoverOnBoot();
  if (recoveryReport.recovered.length) {
    logLine({ level: 'info', msg: 'crash_recovery', recovered: recoveryReport.recovered.length });
  }
  // 启动后自动续跑被恢复的 rerun 任务（异步，不阻塞启动）
  setTimeout(() => {
    void orchestrator.resumeRecovered().catch(() => undefined);
  }, 50).unref?.();

  const router = new Router();
  const app: App = {
    cfg,
    db,
    bus,
    keys,
    auth,
    audit,
    tasks,
    notifier,
    prompts,
    translate,
    gateway,
    permissions,
    orchestrator,
    ui,
    backup,
    scheduler,
    checkins,
    ingress,
    plugins,
    tunnel,
    ssh,
    nodes,
    connectors,
    alerts,
    budget,
    retention,
    backupTargets,
    terminal,
    octopus,
    quotaPool,
    externalGateway,
  takeover,
  agentRunner,
  skills,
  bots,
  github,
    startedAt,
    vault,
    server: undefined as unknown as http.Server,
    port: () => 0,
    start: async () => ({ port: 0, url: '' }),
    close: async () => undefined,
    setFault: (name: string, enabled: boolean) => {
      if (enabled) cfg.faults.add(name);
      else cfg.faults.delete(name);
    },
  };

  // ---------------- 认证工具 ----------------
  const resolveToken = (req: http.IncomingMessage): { token?: string; fromCookie: boolean } => {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) return { token: authHeader.slice(7).trim(), fromCookie: false };
    const cookies = parseCookies(req.headers.cookie);
    return { token: cookies.nexus_session, fromCookie: Boolean(cookies.nexus_session) };
  };

  const requireAuth = (ctx: Ctx): { userId: number; sessionId: string; kind: 'session' | 'device' } => {
    if (!ctx.auth) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    return ctx.auth;
  };

  const requireVault = (userId: number): VaultEntry => {
    const v = vault.get(userId);
    if (!v) throw new HttpError(409, 'VAULT_LOCKED', '密钥库已锁定，请重新登录以解锁凭证');
    return v;
  };

  // ---------------- 公共 / 认证路由 ----------------
  router.add('GET', '/healthz', 'public', (ctx) => {
    ctx.jsonRes(200, { status: 'ok', service: 'nexuscontrol', version: SERVICE_VERSION, mode: cfg.mode, time: nowIso() });
  });

  router.add('GET', '/api/auth/status', 'public', (ctx) => {
    const u = keys.getUser();
    ctx.jsonRes(200, {
      service: 'nexuscontrol',
      initialized: auth.isInitialized(),
      needsSetup: !auth.isInitialized(),
      mode: cfg.mode,
      version: SERVICE_VERSION,
      defaultCredentials: auth.isDefaultCredentials(),
      username: u?.username ?? null,
      config: publicConfig(cfg),
    });
  });

  router.add('POST', '/api/auth/setup', 'auth', async (ctx) => {
    if (auth.isInitialized() && auth.isDefaultCredentials()) {
      // 默认凭据（root/123456）首次设置新密码：视为初始化改密，可一并改用户名
      const password = String(ctx.json?.password ?? '');
      const username = ctx.json?.username ? String(ctx.json.username).trim() : undefined;
      let res: Awaited<ReturnType<typeof auth.changePassword>>;
      try {
        res = await auth.changePassword('123456', password);
        if (username) await keys.changeUsername(username);
      } catch (err) {
        throw new HttpError(400, 'INVALID_PASSWORD', (err as Error).message);
      }
      await audit.log({ requestId: ctx.requestId, actor: 'setup', action: 'auth.setup', resource: 'user', meta: { mode: 'default-rotation' }, ip: ctx.ip });
      const login = await auth.login(password, 'setup');
      vault.set(login.userId, { dek: (await keys.unlock(password)).dek, keyVersion: (await keys.unlock(password)).keyVersion });
      const maxAge = Math.floor(cfg.sessionTtlHours * 3600);
      ctx.jsonRes(201, { recoveryCode: res.recoveryCode, token: login.token, expiresAt: login.expiresAt, userId: login.userId, username: keys.getUser()?.username, defaultCredentials: false }, {
        'set-cookie': `nexus_session=${login.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${cfg.isProduction ? '; Secure' : ''}`,
      });
      return;
    }
    if (auth.isInitialized()) throw new HttpError(409, 'ALREADY_INITIALIZED', '系统已初始化，请直接登录');
    const password = String(ctx.json?.password ?? '');
    let recoveryCode: string;
    try {
      ({ recoveryCode } = await auth.setup(password));
    } catch (err) {
      throw new HttpError(400, 'INVALID_PASSWORD', (err as Error).message);
    }
    await audit.log({ requestId: ctx.requestId, actor: 'setup', action: 'auth.setup', resource: 'user', meta: {}, ip: ctx.ip });
    const login = await auth.login(password, 'setup');
    const { userId } = auth.validate(login.token)!;
    const unlocked = await keys.unlock(password);
    vault.set(userId, { dek: unlocked.dek, keyVersion: unlocked.keyVersion });
    const maxAge = Math.floor(cfg.sessionTtlHours * 3600);
    ctx.jsonRes(201, { recoveryCode, token: login.token, expiresAt: login.expiresAt, userId }, {
      'set-cookie': `nexus_session=${login.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${cfg.isProduction ? '; Secure' : ''}`,
    });
  });

  router.add('POST', '/api/auth/login', 'auth', async (ctx) => {
    const password = String(ctx.json?.password ?? '');
    const username = ctx.json?.username !== undefined && ctx.json?.username !== null ? String(ctx.json.username).trim() : undefined;
    if (!password) throw new HttpError(400, 'BAD_REQUEST', '请输入密码');
    let login: { token: string; expiresAt: string; userId: number };
    try {
      login = await auth.login(password, 'web', username || undefined);
    } catch (err) {
      await audit.log({ requestId: ctx.requestId, actor: 'anonymous', action: 'auth.login', outcome: 'denied', ip: ctx.ip, meta: { reason: (err as Error).name } });
      throw new HttpError(401, 'BAD_PASSWORD', '用户名或密码错误');
    }
    const unlocked = await keys.unlock(password);
    vault.set(login.userId, { dek: unlocked.dek, keyVersion: unlocked.keyVersion });
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'auth.login', outcome: 'ok', ip: ctx.ip });
    const maxAge = Math.floor(cfg.sessionTtlHours * 3600);
    ctx.jsonRes(200, { token: login.token, expiresAt: login.expiresAt, userId: login.userId, username: keys.getUser()?.username ?? 'root', defaultCredentials: auth.isDefaultCredentials() }, {
      'set-cookie': `nexus_session=${login.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${cfg.isProduction ? '; Secure' : ''}`,
    });
  });

  router.add('POST', '/api/auth/logout', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    if (a.kind === 'session') await auth.logout(a.sessionId);
    else await auth.revokeDevice(a.sessionId);
    ctx.jsonRes(200, { ok: true }, { 'set-cookie': 'nexus_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  });

  router.add('POST', '/api/auth/recover', 'auth', async (ctx) => {
    const recoveryCode = String(ctx.json?.recoveryCode ?? '');
    const newPassword = String(ctx.json?.newPassword ?? '');
    if (!recoveryCode || !newPassword) throw new HttpError(400, 'BAD_REQUEST', '缺少恢复密钥或新密码');
    let res: Awaited<ReturnType<typeof auth.recover>>;
    try {
      res = await auth.recover(recoveryCode, newPassword);
    } catch (err) {
      if (err instanceof CryptoError) throw new HttpError(400, 'BAD_RECOVERY_CODE', err.message);
      throw new HttpError(400, 'INVALID_PASSWORD', (err as Error).message);
    }
    await auth.revokeAllSessions((keys.getUser() as { id: number }).id);
    await audit.log({ requestId: ctx.requestId, actor: 'recovery', action: 'auth.recover', outcome: 'ok', ip: ctx.ip, meta: { durationMs: Math.round(res.durationMs), reencrypted: res.reencrypted } });
    ctx.jsonRes(200, { ok: true, newRecoveryCode: res.recoveryCode, durationMs: res.durationMs, reencrypted: res.reencrypted });
  });

  // ---------------- 连接探测与模式 ----------------
  router.add('POST', '/api/mode/probe', 'auth', async (ctx) => {
    const url = String(ctx.json?.url ?? '');
    const result = await probeServer(url);
    await audit.log({ requestId: ctx.requestId, actor: 'anonymous', action: 'mode.probe', outcome: result.ok ? 'ok' : 'error', ip: ctx.ip, meta: { url, reasons: result.reasons } });
    ctx.jsonRes(200, result);
  });

  // ---------------- 设备授权（阶段 8） ----------------
  router.add('POST', '/api/device/code', 'auth', async (ctx) => {
    const res = await auth.startDeviceAuth(String(ctx.json?.client_name ?? 'cli'));
    ctx.jsonRes(200, res);
  });

  router.add('POST', '/api/device/token', 'auth', async (ctx) => {
    const deviceCode = String(ctx.json?.device_code ?? '');
    const res = await auth.pollDevice(deviceCode);
    if (res.status === 'authorized') {
      await audit.log({ requestId: ctx.requestId, actor: 'device', action: 'device.authorized', ip: ctx.ip });
      ctx.jsonRes(200, { access_token: res.access_token, token_type: 'bearer', expires_in: res.expires_in });
      return;
    }
    const codeMap: Record<string, number> = { pending: 400, slow_down: 400, denied: 403, expired: 400 };
    ctx.jsonRes(codeMap[res.status] ?? 400, { error: res.status === 'pending' ? 'authorization_pending' : res.status === 'slow_down' ? 'slow_down' : res.status === 'denied' ? 'access_denied' : 'expired_token', error_description: res.error });
  });

  router.add('POST', '/api/device/approve', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    await auth.approveDevice(String(ctx.json?.userCode ?? ''), a.userId);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'device.approve', outcome: 'ok', ip: ctx.ip });
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/device/deny', 'api', async (ctx) => {
    requireAuth(ctx);
    await auth.denyDevice(String(ctx.json?.userCode ?? ''));
    ctx.jsonRes(200, { ok: true });
  });

  router.add('GET', '/api/device/list', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { devices: auth.listDevices(), sessions: auth.listSessions(1) });
  });

  router.add('POST', '/api/device/:id/revoke', 'api', async (ctx) => {
    requireAuth(ctx);
    await auth.revokeDevice(ctx.params.id);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'device.revoke', resource: ctx.params.id, ip: ctx.ip });
    ctx.jsonRes(200, { ok: true });
  });

  // ---------------- 密钥管理（阶段 1.5） ----------------
  router.add('POST', '/api/auth/change-password', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const oldPassword = String(ctx.json?.oldPassword ?? '');
    const newPassword = String(ctx.json?.newPassword ?? '');
    if (!oldPassword || !newPassword) throw new HttpError(400, 'BAD_REQUEST', '缺少旧密码或新密码');
    let res: Awaited<ReturnType<typeof auth.changePassword>>;
    try {
      res = await auth.changePassword(oldPassword, newPassword);
    } catch (err) {
      if (err instanceof CryptoError) throw new HttpError(401, 'BAD_PASSWORD', '当前主密码错误');
      throw new HttpError(400, 'INVALID_PASSWORD', (err as Error).message);
    }
    if (ctx.json?.newUsername !== undefined && String(ctx.json.newUsername).trim()) {
      try {
        await keys.changeUsername(String(ctx.json.newUsername));
      } catch (err) {
        throw new HttpError(400, 'INVALID_USERNAME', (err as Error).message);
      }
    }
    const unlocked = await keys.unlock(newPassword);
    vault.set(a.userId, { dek: unlocked.dek, keyVersion: unlocked.keyVersion });
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'auth.change_password', outcome: 'ok', ip: ctx.ip, meta: { durationMs: Math.round(res.durationMs), reencrypted: res.reencrypted, keyVersion: res.keyVersion } });
    ctx.jsonRes(200, { ok: true, durationMs: res.durationMs, reencrypted: res.reencrypted, newRecoveryCode: res.recoveryCode, keyVersion: res.keyVersion });
  });

  router.add('POST', '/api/auth/revoke-sessions', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const count = await auth.revokeAllSessions(a.userId, a.sessionId);
    ctx.jsonRes(200, { ok: true, revoked: count });
  });

  // ---------------- 模型与协议层（阶段 2） ----------------
  router.add('GET', '/api/providers', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { providers: gateway.listProviders(), routes: gateway.listRoutes() });
  });

  router.add('POST', '/api/providers', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    const body = ctx.json ?? {};
    const p = await gateway.addProvider(
      {
        name: String(body.name ?? '').trim(),
        label: String(body.label ?? body.name ?? '').trim(),
        protocol: body.protocol,
        baseUrl: String(body.baseUrl ?? '').trim(),
        models: Array.isArray(body.models) ? body.models.map(String) : String(body.models ?? '').split(',').map((s: string) => s.trim()).filter(Boolean),
        apiKey: body.apiKey ? String(body.apiKey) : undefined,
      },
      v.dek,
      v.keyVersion,
    );
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'provider.create', resource: p.id, ip: ctx.ip, meta: { name: p.name, protocol: p.protocol } });
    ctx.jsonRes(201, { provider: { id: p.id, name: p.name, label: p.label, protocol: p.protocol, baseUrl: p.base_url, models: parseJson(p.models, []) } });
  });

  router.add('PUT', '/api/providers/routes', 'api', async (ctx) => {
    requireAuth(ctx);
    const routes = Array.isArray(ctx.json?.routes) ? ctx.json.routes : [];
    for (const r of routes) {
      if (!['task', 'role', 'default'].includes(r.matchKind)) throw new HttpError(400, 'BAD_REQUEST', 'matchKind 非法');
      if (!gateway.getProvider(String(r.providerId))) throw new HttpError(400, 'BAD_REQUEST', `供应商不存在: ${r.providerId}`);
    }
    await gateway.setRoutes(routes);
    ctx.jsonRes(200, { ok: true, routes: gateway.listRoutes() });
  });

  router.add('GET', '/api/prompts', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { layers: prompts.layers() });
  });

  router.add('PUT', '/api/prompts', 'api', async (ctx) => {
    requireAuth(ctx);
    const scope = String(ctx.json?.scope ?? '');
    if (!['model', 'account', 'session'].includes(scope)) throw new HttpError(400, 'BAD_REQUEST', 'scope 非法');
    try {
      await prompts.setLayer(scope as 'model' | 'account' | 'session', String(ctx.json?.scopeId ?? ''), String(ctx.json?.content ?? ''));
    } catch (err) {
      if (err instanceof PromptValidationError) throw new HttpError(400, 'INVALID_PROMPT', err.message);
      throw err;
    }
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/prompts/preview', 'api', (ctx) => {
    const a = requireAuth(ctx);
    const merged = prompts.merge({
      modelId: ctx.json?.modelId ? String(ctx.json.modelId) : undefined,
      userId: a.userId,
      sessionId: ctx.json?.sessionId ? String(ctx.json.sessionId) : undefined,
      variables: { userName: 'admin', userGroups: ['ops'], timeZone: String(ctx.json?.timeZone ?? 'Asia/Shanghai') },
    });
    ctx.jsonRes(200, merged);
  });

  router.add('POST', '/api/translate', 'api', async (ctx) => {
    requireAuth(ctx);
    const req = (ctx.json ?? {}) as TranslateRequest;
    const res = await translate.translate(req);
    ctx.jsonRes(200, res);
  });

  router.add('POST', '/api/chat', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    const body = ctx.json ?? {};
    const agent = String(body.agent ?? 'assistant');
    const depth = (body.thinkingDepth ?? 'medium') as ThinkingDepth;
    const providerId = body.providerId ? String(body.providerId) : undefined;
    const route = providerId ? { providerId, model: String(body.model ?? '') } : gateway.resolveRoute({ role: agent, taskType: body.taskType ? String(body.taskType) : undefined });
    if (!route) throw new HttpError(400, 'NO_ROUTE', '未找到可用模型路由，请先配置供应商与路由表');
    const perm = permissions.check({ agent, providerId: route.providerId, capability: 'thinking_depth', value: depth });
    if (!perm.allowed) {
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'chat', outcome: 'denied', meta: { reason: perm.reason } });
      throw new HttpError(403, 'PERMISSION_DENIED', perm.reason);
    }
    const messages = Array.isArray(body.messages) && body.messages.length ? body.messages : [{ role: 'user', content: String(body.prompt ?? '你好') }];
    try {
      const result = await gateway.chat({ providerId: route.providerId, model: route.model, messages, thinkingDepth: depth, thinkingMode: body.thinkingMode !== false, project: body.project, taskId: body.taskId }, v.dek);
      ctx.jsonRes(200, result);
    } catch (err) {
      if (err instanceof GatewayError) throw new HttpError(err.code === 'TIMEOUT' ? 504 : 502, `GATEWAY_${err.code}`, err.message);
      throw err;
    }
  });

  router.add('GET', '/api/usage', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, gateway.usageSummary());
  });

  // ---------------- 多 Agent 编排（阶段 3） ----------------
  router.add('GET', '/api/tasks', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { tasks: tasks.listTasks(100) });
  });

  router.add('POST', '/api/tasks/boot', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const instruction = String(ctx.json?.instruction ?? '').trim();
    if (!instruction) throw new HttpError(400, 'BAD_REQUEST', '请输入任务指令');
    const role = ctx.json?.role ? String(ctx.json.role) : undefined;
    const bundle = await orchestrator.boot(instruction, { role, taskType: ctx.json?.taskType, personaId: ctx.json?.personaId, modelId: ctx.json?.modelId });
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'task.boot', resource: bundle.task.id, ip: ctx.ip, meta: { role: role ?? 'planner' } });
    const v = vault.get(a.userId);
    const final = await orchestrator.runTask(bundle.task.id, { dek: v?.dek, thinkingDepth: (ctx.json?.thinkingDepth as ThinkingDepth) ?? 'medium', userId: a.userId });
    ctx.jsonRes(201, { task: final });
  });

  router.add('GET', '/api/tasks/:id', 'api', (ctx) => {
    requireAuth(ctx);
    const detail = tasks.getTaskDetail(ctx.params.id);
    if (!detail) throw new HttpError(404, 'NOT_FOUND', '任务不存在');
    ctx.jsonRes(200, detail);
  });

  router.add('GET', '/api/personas', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { personas: orchestrator.listPersonas() });
  });

  router.add('POST', '/api/personas', 'api', async (ctx) => {
    requireAuth(ctx);
    const p = ctx.json as Persona;
    if (!p || typeof p !== 'object') throw new HttpError(400, 'BAD_REQUEST', '人设格式非法');
    try {
      const saved = await orchestrator.savePersona(p);
      ctx.jsonRes(201, { persona: saved });
    } catch (err) {
      throw new HttpError(400, 'INVALID_PERSONA', (err as Error).message);
    }
  });

  router.add('GET', '/api/permissions', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { rules: permissions.list() });
  });

  router.add('PUT', '/api/permissions', 'api', async (ctx) => {
    requireAuth(ctx);
    const agent = String(ctx.json?.agent ?? '').trim();
    if (!agent) throw new HttpError(400, 'BAD_REQUEST', '缺少 agent');
    const providerId = ctx.json?.providerId ? String(ctx.json.providerId) : null;
    const caps = ctx.json?.caps ?? {};
    if (caps.thinking_depth && (!Array.isArray(caps.thinking_depth) || caps.thinking_depth.some((d: string) => !['low', 'medium', 'high'].includes(d)))) {
      throw new HttpError(400, 'BAD_REQUEST', 'thinking_depth 仅支持 low/medium/high');
    }
    if (caps.budget_usd !== undefined && (typeof caps.budget_usd !== 'number' || caps.budget_usd < 0)) throw new HttpError(400, 'BAD_REQUEST', 'budget_usd 非法');
    await permissions.setRule(agent, providerId, caps);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'permission.set', resource: agent, meta: { providerId, caps } });
    ctx.jsonRes(200, { rules: permissions.list() });
  });

  // ---------------- 福利聚合（阶段 5） ----------------
  router.add('GET', '/api/checkins', 'api', (ctx) => {
    requireAuth(ctx);
    const tz = String(ctx.query.get('tz') || db.get('user_timezone') || 'Asia/Shanghai');
    ctx.jsonRes(200, { timezone: tz, items: checkins.list(tz) });
  });

  router.add('POST', '/api/checkins/claim-all', 'api', async (ctx) => {
    requireAuth(ctx);
    const tz = String(ctx.query.get('tz') || db.get('user_timezone') || 'Asia/Shanghai');
    const results = await checkins.claimAll(tz);
    ctx.jsonRes(200, { results });
  });

  router.add('POST', '/api/checkins/:id/claim', 'api', async (ctx) => {
    requireAuth(ctx);
    const tz = String(ctx.query.get('tz') || db.get('user_timezone') || 'Asia/Shanghai');
    const res = await checkins.claim(ctx.params.id, tz);
    if (!res.ok) throw new HttpError(422, 'CLAIM_UNSUPPORTED', res.message);
    ctx.jsonRes(200, res);
  });

  // ---------------- 通知中心（阶段 1b） ----------------
  router.add('GET', '/api/notifications', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await notifier.list(80), deadLetters: await notifier.deadLetters(80), channels: notifier.channels() });
  });

  router.add('POST', '/api/notifications/test', 'api', async (ctx) => {
    requireAuth(ctx);
    const channel = String(ctx.json?.channel ?? 'inapp');
    const result = await notifier.notify(channel, {
      id: `manual:${uuid()}`,
      level: (ctx.json?.level as 'info' | 'warn' | 'error') ?? 'info',
      title: String(ctx.json?.title ?? '测试通知'),
      body: String(ctx.json?.body ?? '这是一条来自 NexusControl 的测试通知'),
      meta: ctx.json?.meta ?? {},
    });
    ctx.jsonRes(200, { result });
  });

  router.add('POST', '/api/notifications/dead-letters/:id/replay', 'api', async (ctx) => {
    requireAuth(ctx);
    const result = await notifier.replayDeadLetter(ctx.params.id);
    if (!result) throw new HttpError(404, 'NOT_FOUND', '死信不存在');
    ctx.jsonRes(200, { result });
  });

  // ---------------- 监控 / 定时任务（阶段 9） ----------------
  router.add('GET', '/api/system/metrics', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, collectMetrics(db));
  });

  router.add('GET', '/api/jobs', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { jobs: scheduler.listJobs() });
  });

  router.add('POST', '/api/jobs', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const job = await scheduler.createJob({
        name: String(ctx.json?.name ?? '').trim(),
        kind: ctx.json?.kind,
        schedule: String(ctx.json?.schedule ?? ''),
        timezone: ctx.json?.timezone ? String(ctx.json.timezone) : undefined,
        stages: ctx.json?.stages,
      });
      ctx.jsonRes(201, { job });
    } catch (err) {
      throw new HttpError(400, 'INVALID_JOB', (err as Error).message);
    }
  });

  router.add('POST', '/api/jobs/:id/run', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const result = await scheduler.runJob(ctx.params.id);
      ctx.jsonRes(200, result);
    } catch (err) {
      throw new HttpError(400, 'JOB_RUN_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/jobs/:id/toggle', 'api', async (ctx) => {
    requireAuth(ctx);
    const job = await scheduler.setEnabled(ctx.params.id, Boolean(ctx.json?.enabled));
    if (!job) throw new HttpError(404, 'NOT_FOUND', '任务不存在');
    ctx.jsonRes(200, { job });
  });

  router.add('DELETE', '/api/jobs/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await scheduler.deleteJob(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  // ---------------- 备份与恢复（阶段 1.5 / 10） ----------------
  router.add('GET', '/api/backups', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { backups: backup.list() });
  });

  router.add('POST', '/api/backups', 'api', async (ctx) => {
    requireAuth(ctx);
    const rec = await backup.create('manual', ctx.json?.note ? String(ctx.json.note) : undefined);
    const targets = rec.ok ? await backupTargets.distribute(rec) : [];
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'backup.create', resource: rec.id, ip: ctx.ip, meta: { size: rec.size, ok: rec.ok } });
    ctx.jsonRes(201, { backup: rec, targets });
  });

  router.add('POST', '/api/backups/restore', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const file = String(ctx.json?.file ?? '');
    const password = String(ctx.json?.password ?? '');
    if (!file || !password) throw new HttpError(400, 'BAD_REQUEST', '缺少备份文件或主密码');
    const res = await backup.restore(file, password);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'backup.restore', outcome: res.ok ? 'ok' : 'denied', ip: ctx.ip, meta: { file: path.basename(file), code: res.code } });
    if (!res.ok) {
      ctx.jsonRes(res.code === 'PASSWORD_MISMATCH' ? 409 : 400, { error: { code: res.code, message: res.message, guidance: res.guidance }, ok: false });
      return;
    }
    const unlocked = await keys.unlock(password);
    vault.set(a.userId, { dek: unlocked.dek, keyVersion: unlocked.keyVersion });
    ctx.jsonRes(200, res);
  });

  // ---------------- 设置概览 ----------------
  router.add('GET', '/api/settings/overview', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, {
      timezone: db.get('user_timezone') || 'Asia/Shanghai',
      webhookSecret: db.get('webhook_secret') || '',
      webhookUrl: db.get('webhook_url') || '',
      notifyTelegramChat: db.get('notify_telegram_chat') || '',
      notifyTelegramTokenSet: Boolean(db.get('notify_telegram_token')),
      notifyFeishuWebhook: db.get('notify_feishu_webhook') || '',
      dataDir: cfg.dataDir,
      mode: cfg.mode,
      bind: cfg.bind,
      translateBackendConfigured: Boolean(cfg.translateBackend),
      faults: [...cfg.faults],
      setup: { initialized: auth.isInitialized(), defaultCredentials: false },
    });
  });

  router.add('PUT', '/api/settings/overview', 'api', async (ctx) => {
    requireAuth(ctx);
    if (ctx.json?.timezone !== undefined) {
      const tz = String(ctx.json.timezone);
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
      } catch {
        throw new HttpError(400, 'BAD_TIMEZONE', `时区非法: ${tz}`);
      }
      await db.set('user_timezone', tz);
    }
    if (ctx.json?.webhookUrl !== undefined) await db.set('webhook_url', String(ctx.json.webhookUrl));
    if (ctx.json?.notifyTelegramChat !== undefined) await db.set('notify_telegram_chat', String(ctx.json.notifyTelegramChat));
    if (ctx.json?.notifyTelegramToken !== undefined && String(ctx.json.notifyTelegramToken) !== '') await db.set('notify_telegram_token', String(ctx.json.notifyTelegramToken));
    if (ctx.json?.clearTelegramToken) await db.set('notify_telegram_token', '');
    if (ctx.json?.notifyFeishuWebhook !== undefined) {
      const url = String(ctx.json.notifyFeishuWebhook);
      if (url && !/^https:\/\//.test(url)) throw new HttpError(400, 'BAD_WEBHOOK', '飞书 Webhook 必须为 HTTPS 地址');
      await db.set('notify_feishu_webhook', url);
    }
    ctx.jsonRes(200, { ok: true });
  });

  // ---------------- 审计 ----------------
  router.add('GET', '/api/audit', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, {
      items: audit.query({
        limit: Number(ctx.query.get('limit') || 100),
        action: ctx.query.get('action') || undefined,
        outcome: ctx.query.get('outcome') || undefined,
        since: ctx.query.get('since') || undefined,
      }),
    });
  });

  // ---------------- 外观与吉祥物（阶段 13） ----------------
  router.add('GET', '/api/ui/config', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { config: ui.getConfig() });
  });

  router.add('PUT', '/api/ui/config', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const config = await ui.updateConfig(ctx.json ?? {});
      ctx.jsonRes(200, { config });
    } catch (err) {
      throw new HttpError(400, 'INVALID_UI_CONFIG', (err as Error).message);
    }
  });

  router.add('POST', '/api/ui/background', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const saved = await ui.saveBackground(ctx.body);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'ui.background', resource: saved.filename, meta: { size: saved.size } });
      ctx.jsonRes(201, saved);
    } catch (err) {
      throw new HttpError(400, 'INVALID_BACKGROUND', (err as Error).message);
    }
  });

  router.add('GET', '/api/ui/themes', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { themes: ui.themes() });
  });

  router.add('PUT', '/api/ui/themes', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      await ui.putTheme({ id: String(ctx.json?.id ?? ''), label: String(ctx.json?.label ?? ''), description: ctx.json?.description ? String(ctx.json.description) : '', css: ctx.json?.css });
      ctx.jsonRes(200, { ok: true });
    } catch (err) {
      throw new HttpError(400, 'INVALID_THEME', (err as Error).message);
    }
  });

  router.add('GET', '/api/ui/mascots', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { mascots: ui.mascots() });
  });

  router.add('POST', '/api/ui/mascots', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      await ui.uploadMascot(ctx.json?.pack ?? ctx.json);
      ctx.jsonRes(201, { ok: true, mascots: ui.mascots() });
    } catch (err) {
      throw new HttpError(400, 'INVALID_MASCOT', (err as Error).message);
    }
  });

  router.add('POST', '/api/ui/mascots/custom-image', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const res = await ui.uploadCustomImageMascot(ctx.json ?? {});
      ctx.jsonRes(201, { ok: true, ...res, public: ui.publicConfig() });
    } catch (err) {
      throw new HttpError(400, 'INVALID_MASCOT_IMAGE', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/ui/mascots/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      await ui.deleteCustomMascot(ctx.params.id);
      ctx.jsonRes(200, { ok: true, public: ui.publicConfig() });
    } catch (err) {
      throw new HttpError(400, 'MASCOT_DELETE_FAILED', (err as Error).message);
    }
  });

  // 匿名公开配置（白名单构造，ADR-006）
  router.add('GET', '/api/ui/public', 'public', (ctx) => {
    ctx.jsonRes(200, ui.publicConfig(), { 'cache-control': 'public, max-age=15' });
  });

  router.add('GET', '/api/ui/themes/:id/css', 'public', (ctx) => {
    const css = ui.themeCss(ctx.params.id);
    if (!css) throw new HttpError(404, 'NOT_FOUND', '主题不存在');
    ctx.send(200, css, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=60' });
  });

  router.add('GET', '/api/ui/mascot/:id/sprite/:state', 'public', (ctx) => {
    const sprite = ui.mascotSprite(ctx.params.id, ctx.params.state);
    if (!sprite) throw new HttpError(404, 'NOT_FOUND', '吉祥物不存在');
    if (sprite.type === 'svg') ctx.send(200, sprite.data, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60' });
    else {
      const dm = /^data:([^;]+);base64,/.exec(String(sprite.data));
      ctx.send(200, Buffer.from(String(sprite.data).replace(/^data:[^;]+;base64,/, ''), 'base64'), { 'content-type': dm ? dm[1] : 'image/png', 'cache-control': 'public, max-age=60' });
    }
  });

  router.add('GET', '/api/ui/background/:file', 'public', (ctx) => {
    const p = ui.backgroundFile(ctx.params.file);
    if (!p) throw new HttpError(404, 'NOT_FOUND', '背景不存在');
    const ext = path.extname(p).slice(1);
    const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
    ctx.send(200, fs.readFileSync(p), { 'content-type': mime, 'cache-control': 'public, max-age=31536000, immutable' });
  });

  // ---------------- Webhook（阶段 4，签名校验） ----------------
  router.add(
    'POST',
    '/api/webhook/:channel',
    'webhook',
    async (ctx) => {
      const secret = db.get('webhook_secret') ?? '';
      const sig = String(ctx.req.headers['x-nexus-signature'] ?? '');
      const ts = String(ctx.req.headers['x-nexus-timestamp'] ?? '');
      if (!ingress.verifyWebhookSignature(secret, ctx.body, sig, ts)) {
        await audit.log({ requestId: ctx.requestId, actor: 'webhook', action: 'webhook.rejected', resource: ctx.params.channel, outcome: 'denied', ip: ctx.ip, meta: { reason: 'bad_signature' } });
        throw new HttpError(403, 'INVALID_SIGNATURE', 'webhook 签名校验失败');
      }
      const payload = parseJson<Record<string, unknown>>(ctx.body.toString('utf8'), {});
      const id = `webhook:${ctx.params.channel}:${sha256Hex(ctx.body).slice(0, 16)}`;
      await notifier.notify('inapp', { id, level: 'info', title: `来自 ${ctx.params.channel} 的消息`, body: String(payload.text ?? payload.message ?? JSON.stringify(payload).slice(0, 200)), meta: payload });
      await audit.log({ requestId: ctx.requestId, actor: 'webhook', action: 'webhook.accepted', resource: ctx.params.channel, ip: ctx.ip });
      ctx.jsonRes(200, { ok: true, id });
    },
    { rawBody: true },
  );


  // ---------------- v0.4.0：Agent 接管、BOT 协作、技能库、插件双市场、GitHub ----------------

  // 智能体目录与接管
  router.add('GET', '/api/agents/catalog', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: takeover.scan(), takeovers: takeover.listNativeTakeovers(), installJobs: [...installJobs.values()].slice(0, 20) });
  });

  router.add('GET', '/api/agents/install-jobs', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: [...installJobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) });
  });

  router.add('POST', '/api/agents/:id/install', 'api', (ctx) => {
    requireAuth(ctx);
    const spec = getAgentSpec(ctx.params.id);
    if (!spec) throw new HttpError(404, 'AGENT_NOT_FOUND', '未知智能体');
    const id = uuid('inst');
    const rec = { id, agentId: spec.id, command: spec.installCommand, status: 'running', output: `$ ${spec.installCommand}\n`, startedAt: nowIso(), finishedAt: null as string | null };
    installJobs.set(id, rec);
    const child = spawn(spec.installCommand, { shell: true, cwd: cfg.dataDir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 180_000);
    timer.unref?.();
    child.stdout?.on('data', (d: Buffer) => { rec.output = (rec.output + d.toString('utf8')).slice(-30_000); });
    child.stderr?.on('data', (d: Buffer) => { rec.output = (rec.output + d.toString('utf8')).slice(-30_000); });
    child.on('error', (e) => { clearTimeout(timer); rec.status = 'error'; rec.output += `\n${e.message}`; rec.finishedAt = nowIso(); });
    child.on('close', (code) => { clearTimeout(timer); rec.status = code === 0 ? 'done' : 'error'; rec.output += `\n[exit=${code}]`; rec.finishedAt = nowIso(); });
    ctx.jsonRes(202, { job: rec });
  });

  router.add('POST', '/api/agents/:id/session-preview', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const preview = await takeover.previewSession({ agentId: ctx.params.id, providerId: ctx.json?.providerId, model: ctx.json?.model, baseUrl: ctx.json?.baseUrl });
      ctx.jsonRes(200, preview);
    } catch (err) {
      throw new HttpError(400, 'SESSION_PREVIEW_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/agents/:id/run', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    try {
      const run = await agentRunner.start({
        agentId: ctx.params.id,
        prompt: String(ctx.json?.prompt || ''),
        cwd: ctx.json?.cwd ? String(ctx.json.cwd) : undefined,
        providerId: ctx.json?.providerId ? String(ctx.json.providerId) : undefined,
        model: ctx.json?.model ? String(ctx.json.model) : undefined,
        surface: ctx.json?.surface === 'acp' ? 'acp' : 'cli',
        command: ctx.json?.command ? String(ctx.json.command) : undefined,
        args: Array.isArray(ctx.json?.args) ? ctx.json!.args.map(String) : undefined,
        timeoutMs: Number(ctx.json?.timeoutMs) || 300_000,
        permissionMode: ctx.json?.permissionMode ? String(ctx.json.permissionMode) : undefined,
      });
      await audit.log({ requestId: ctx.requestId, actor: String(a.userId), action: 'agent.run', resource: run.id, meta: { agentId: run.agentId, model: run.model } });
      ctx.jsonRes(201, { run });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'AGENT_RUN_FAILED', (err as Error).message);
    }
  });

  router.add('GET', '/api/agents/runs', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: agentRunner.list() });
  });

  router.add('GET', '/api/agents/runs/:runId', 'api', (ctx) => {
    requireAuth(ctx);
    const r = agentRunner.get(ctx.params.runId);
    if (!r) throw new HttpError(404, 'RUN_NOT_FOUND', '执行记录不存在');
    ctx.jsonRes(200, { run: r });
  });

  router.add('POST', '/api/agents/runs/:runId/stop', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { ok: agentRunner.stop(ctx.params.runId) });
  });

  router.add('GET', '/api/agents/takeovers', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: takeover.listNativeTakeovers() });
  });

  router.add('POST', '/api/agents/takeover/native', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const r = await takeover.applyNative({ agentId: String(ctx.json?.agentId || ''), providerId: ctx.json?.providerId, model: ctx.json?.model, homeDir: ctx.json?.homeDir ? String(ctx.json.homeDir) : undefined });
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'agent.native_takeover', resource: String(ctx.json?.agentId), ip: ctx.ip, meta: r });
      ctx.jsonRes(201, r);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'TAKEOVER_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/agents/takeover/restore-all', 'api', async (ctx) => {
    requireAuth(ctx);
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const t of takeover.listNativeTakeovers()) {
      if (!t.active) continue;
      try { await takeover.restoreNative(t.id); results.push({ id: t.id, ok: true }); }
      catch (e) { results.push({ id: t.id, ok: false, error: (e as Error).message }); }
    }
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'agent.restore_all_takeovers', resource: 'all', ip: ctx.ip });
    ctx.jsonRes(200, { results });
  });

  router.add('POST', '/api/agents/takeover/:takeoverId/restore', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const r = await takeover.restoreNative(ctx.params.takeoverId);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'agent.restore_takeover', resource: ctx.params.takeoverId, ip: ctx.ip });
      ctx.jsonRes(200, r);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'RESTORE_FAILED', (err as Error).message);
    }
  });

  // BOT 常驻与多智能体协作
  router.add('GET', '/api/bots/templates', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: bots.templates() });
  });

  router.add('GET', '/api/bots/groups', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: bots.listGroups() });
  });

  router.add('POST', '/api/bots/groups', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, { group: await bots.saveGroup(ctx.json ?? {}) });
  });

  router.add('PUT', '/api/bots/groups/:groupId', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { group: await bots.saveGroup(ctx.json ?? {}, ctx.params.groupId) });
  });

  router.add('DELETE', '/api/bots/groups/:groupId', 'api', async (ctx) => {
    requireAuth(ctx);
    await bots.removeGroup(ctx.params.groupId);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/bots/groups/:groupId/message', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await bots.sendGroupMessage(ctx.params.groupId, String(ctx.json?.text ?? ctx.json?.prompt ?? ''), { cwd: ctx.json?.cwd ? String(ctx.json.cwd) : undefined }));
  });

  router.add('GET', '/api/bots/grants', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: bots.listGrants(), delegations: bots.listDelegations(50) });
  });

  router.add('POST', '/api/bots/grants', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, { grant: await bots.createGrant(ctx.json ?? {}) });
  });

  router.add('POST', '/api/bots/grants/:grantId/revoke', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await bots.revokeGrant(ctx.params.grantId));
  });

  router.add('POST', '/api/bots/delegate', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { delegation: await bots.delegate(null, String(ctx.json?.target || ctx.json?.targetBotId || ''), String(ctx.json?.task || ''), String(ctx.json?.scope || 'workspace')) });
  });

  router.add('GET', '/api/bots/chats/:chatId/messages', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: bots.messages(ctx.params.chatId) });
  });

  router.add('GET', '/api/bots', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: bots.list(), groups: bots.listGroups(), delegations: bots.listDelegations(30) });
  });

  router.add('POST', '/api/bots', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const bot = await bots.create(ctx.json ?? {});
    await audit.log({ requestId: ctx.requestId, actor: String(a.userId), action: 'bot.create', resource: bot.id, ip: ctx.ip, meta: { name: bot.name, agentId: bot.agentId } });
    ctx.jsonRes(201, { bot });
  });

  router.add('GET', '/api/bots/:botId', 'api', (ctx) => {
    requireAuth(ctx);
    const bot = bots.get(ctx.params.botId);
    if (!bot) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    ctx.jsonRes(200, { bot, chats: bots.listChats(bot.id) });
  });

  router.add('PUT', '/api/bots/:botId', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { bot: await bots.update(ctx.params.botId, ctx.json ?? {}) });
  });

  router.add('DELETE', '/api/bots/:botId', 'api', async (ctx) => {
    requireAuth(ctx);
    await bots.remove(ctx.params.botId);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/bots/:botId/chats', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, { chat: bots.createChat(ctx.params.botId, ctx.json?.title ? String(ctx.json.title) : undefined) });
  });

  router.add('POST', '/api/bots/:botId/messages', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const r = await bots.sendMessage(ctx.params.botId, String(ctx.json?.text ?? ctx.json?.message ?? ''), {
        chatId: ctx.json?.chatId ? String(ctx.json.chatId) : undefined,
        cwd: ctx.json?.cwd ? String(ctx.json.cwd) : undefined,
        scope: ctx.json?.scope ? String(ctx.json.scope) : undefined,
        force: Boolean(ctx.json?.force),
      });
      ctx.jsonRes(200, r);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'BOT_RUN_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/bots/:botId/run-schedule', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await bots.runScheduleNow(ctx.params.botId, String(ctx.json?.scheduleId || '')));
  });

  router.add('POST', '/api/bots/:botId/rotate-webhook-token', 'api', async (ctx) => {
    requireAuth(ctx);
    const cryptoMod = await import('node:crypto');
    const token = cryptoMod.randomBytes(16).toString('hex');
    const bot = await bots.update(ctx.params.botId, { channels: { webhook: { enabled: true, token } } });
    ctx.jsonRes(200, { token, bot });
  });

  // 外部可调用渠道（自带 Token / HMAC 鉴权，不走会话 Cookie）
  router.add('POST', '/webhook/bots/:botId', 'webhook', async (ctx) => {
    const r = await bots.handleWebhook(ctx.params.botId, parseJson<Record<string, any>>(ctx.body.toString('utf8'), {}), ctx.req.headers);
    ctx.jsonRes(r.status, r.payload);
  });

  router.add('POST', '/api/bots/delegate/inbound', 'webhook', async (ctx) => {
    const bearer = String(ctx.req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const r = await bots.handleInboundDelegation(parseJson<Record<string, any>>(ctx.body.toString('utf8'), {}), bearer);
    ctx.jsonRes(r.status, r.payload);
  });

  // 工作技能库（对齐 Octopus SKILL.md 规范）
  router.add('GET', '/api/skill-library', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: skills.list(), targets: SKILL_TARGETS, builtin: skills.builtinCatalog() });
  });

  router.add('POST', '/api/skill-library/seed', 'api', async (ctx) => {
    requireAuth(ctx);
    if (ctx.json?.id) {
      ctx.jsonRes(201, { entry: await skills.seedBuiltin(String(ctx.json.id)), items: skills.list() });
    } else {
      const count = await skills.seedAllBuiltin();
      ctx.jsonRes(200, { count, items: skills.list() });
    }
  });

  router.add('POST', '/api/skill-library/import', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const entry = await skills.importFromUrl(String(ctx.json?.url || ''), {
        scope: ctx.json?.scope === 'project' ? 'project' : 'user',
        projectRoot: ctx.json?.projectRoot ? String(ctx.json.projectRoot) : undefined,
        sha256: ctx.json?.sha256 ? String(ctx.json.sha256) : undefined,
        githubToken: ctx.json?.useGithubToken ? await github.token() : undefined,
      });
      ctx.jsonRes(201, { entry, items: skills.list() });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'SKILL_IMPORT_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/skill-library', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const entry = await skills.save(ctx.json ?? {});
      ctx.jsonRes(201, { entry, items: skills.list() });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'SKILL_SAVE_FAILED', (err as Error).message);
    }
  });

  router.add('GET', '/api/skill-library/:slug', 'api', (ctx) => {
    requireAuth(ctx);
    const scope = ctx.query.get('scope') === 'project' ? 'project' : 'user';
    const projectRoot = ctx.query.get('projectRoot') || '';
    const entry = skills.get(ctx.params.slug, scope, projectRoot);
    if (!entry) throw new HttpError(404, 'SKILL_NOT_FOUND', '技能不存在');
    ctx.jsonRes(200, { entry: { ...entry, body: skills.readBody(entry) }, targets: skills.inspectTargets(entry.slug, scope, projectRoot) });
  });

  router.add('POST', '/api/skill-library/:slug/sync', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const r = await skills.sync(ctx.params.slug, ctx.json?.scope === 'project' ? 'project' : 'user', String(ctx.json?.projectRoot || ''), Array.isArray(ctx.json?.targetIds) ? ctx.json.targetIds.map(String) : [], Array.isArray(ctx.json?.customDirs) ? ctx.json.customDirs.map(String) : []);
      ctx.jsonRes(200, { ...r, items: skills.list() });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'SKILL_SYNC_FAILED', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/skill-library/:slug', 'api', async (ctx) => {
    requireAuth(ctx);
    await skills.remove(ctx.params.slug, ctx.query.get('scope') === 'project' ? 'project' : 'user', ctx.query.get('projectRoot') || '', ctx.query.get('removeFromTargets') === '1');
    ctx.jsonRes(200, { ok: true, items: skills.list() });
  });

  // 插件双市场与主题一键应用
  router.add('GET', '/api/market/plugins', 'api', async (ctx) => {
    requireAuth(ctx);
    const octo = await plugins.fetchOctoCatalog({ q: ctx.query.get('q') || '', category: ctx.query.get('category') || '', refresh: ctx.query.get('refresh') === '1' });
    ctx.jsonRes(200, { native: plugins.builtinMarket(), octopus: octo, installed: plugins.list() });
  });

  router.add('POST', '/api/market/plugins/:pluginId/install', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const plugin = await plugins.installMarketPlugin(ctx.params.pluginId);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'market.install', resource: plugin!.id, ip: ctx.ip, meta: { source: plugin!.source, version: plugin!.version } });
      ctx.jsonRes(201, { plugin, items: plugins.list() });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'MARKET_INSTALL_FAILED', (err as Error).message);
    }
  });

  router.add('GET', '/api/plugins/:pluginId/capabilities', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await plugins.octoCapabilities(ctx.params.pluginId));
  });

  router.add('POST', '/api/plugins/:pluginId/theme', 'api', async (ctx) => {
    requireAuth(ctx);
    const r = await plugins.applyThemeFromPlugin(ctx.params.pluginId, String(ctx.json?.themeKey || ctx.json?.key || ''), ctx.json?.apply !== false);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'theme.apply_from_plugin', resource: r.themeId, ip: ctx.ip });
    ctx.jsonRes(200, { ...r, config: ui.getConfig(), public: ui.publicConfig(), themes: ui.themes() });
  });

  // GitHub 连接与 Git 工作台
  router.add('GET', '/api/github/status', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, github.status());
  });

  router.add('POST', '/api/github/connect/pat', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const r = await github.connectPat({ token: String(ctx.json?.token || ''), apiUrl: ctx.json?.apiUrl }, v.dek, v.keyVersion);
      await audit.log({ requestId: ctx.requestId, actor: String(a.userId), action: 'github.connect_pat', resource: r.account?.login || '', ip: ctx.ip });
      ctx.jsonRes(200, r);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'GITHUB_CONNECT_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/github/disconnect', 'api', async (ctx) => {
    requireAuth(ctx);
    await github.disconnect(ctx.json?.id ? String(ctx.json.id) : undefined);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/github/device/start', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.startDeviceFlow({ clientId: ctx.json?.clientId, apiUrl: ctx.json?.apiUrl }));
  });

  router.add('POST', '/api/github/device/poll', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.pollDeviceFlow(String(ctx.json?.deviceCode || '')));
  });

  router.add('GET', '/api/github/overview', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.overview());
  });

  router.add('GET', '/api/github/repos', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.repos({ search: ctx.query.get('q') || '', page: Number(ctx.query.get('page')) || 1 }) });
  });

  router.add('POST', '/api/github/repos', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.createRepo(ctx.json ?? {}));
  });

  router.add('GET', '/api/github/repos/:owner/:repo/branches', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.branches(ctx.params) });
  });

  router.add('GET', '/api/github/repos/:owner/:repo/issues', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.issues({ ...ctx.params, state: ctx.query.get('state') || 'open' }) });
  });

  router.add('POST', '/api/github/repos/:owner/:repo/issues', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.createIssue({ ...ctx.json, ...ctx.params }));
  });

  router.add('POST', '/api/github/repos/:owner/:repo/issues/:number/comment', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.commentIssue({ ...ctx.params, number: Number(ctx.params.number), body: String(ctx.json?.body || '') }));
  });

  router.add('POST', '/api/github/repos/:owner/:repo/issues/:number/close', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.closeIssue({ ...ctx.params, number: Number(ctx.params.number) }));
  });

  router.add('GET', '/api/github/repos/:owner/:repo/pulls', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.pulls({ ...ctx.params, state: ctx.query.get('state') || 'open' }) });
  });

  router.add('POST', '/api/github/repos/:owner/:repo/pulls', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.createPull({ ...ctx.json, ...ctx.params }));
  });

  router.add('POST', '/api/github/repos/:owner/:repo/pulls/:number/merge', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.mergePull({ ...ctx.params, number: Number(ctx.params.number), method: String(ctx.json?.method || 'squash') }));
  });

  router.add('GET', '/api/github/repos/:owner/:repo/actions', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.workflowRuns(ctx.params) });
  });

  router.add('POST', '/api/github/repos/:owner/:repo/actions/:runId/rerun', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.rerunWorkflow({ ...ctx.params, runId: Number(ctx.params.runId) }));
  });

  router.add('GET', '/api/github/repos/:owner/:repo/releases', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.releases(ctx.params) });
  });

  router.add('POST', '/api/github/repos/:owner/:repo/releases', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.createRelease({ ...ctx.json, ...ctx.params }));
  });

  router.add('GET', '/api/github/git/files', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, github.listFiles({ dir: ctx.query.get('dir') || undefined, sub: ctx.query.get('sub') || '' }));
  });

  router.add('GET', '/api/github/git/file', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, github.readFile({ dir: ctx.query.get('dir') || undefined, rel: String(ctx.query.get('rel') || '') }));
  });

  router.add('PUT', '/api/github/git/file', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, github.writeFile({ dir: ctx.json?.dir, rel: String(ctx.json?.rel || ''), content: String(ctx.json?.content ?? '') }));
  });

  router.add('POST', '/api/github/git/clone', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, await github.clone({ url: String(ctx.json?.url || ''), targetDir: ctx.json?.targetDir, branch: ctx.json?.branch }));
  });

  router.add('POST', '/api/github/git/status', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.gitStatus({ dir: String(ctx.json?.dir || '') }));
  });

  router.add('POST', '/api/github/git/branches', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.gitBranchesAction({ dir: String(ctx.json?.dir || ''), action: String(ctx.json?.action || 'checkout'), name: String(ctx.json?.name || '') }));
  });

  router.add('POST', '/api/github/git/commit', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.gitCommit({ dir: String(ctx.json?.dir || ''), message: String(ctx.json?.message || ''), authorName: ctx.json?.authorName, authorEmail: ctx.json?.authorEmail }));
  });

  router.add('POST', '/api/github/git/worktrees', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: await github.worktrees({ dir: String(ctx.json?.dir || ''), action: ctx.json?.action, targetDir: ctx.json?.targetDir, branch: ctx.json?.branch }) });
  });

  router.add('GET', '/api/github/webhook', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await github.webhookInfo());
  });

  router.add('PUT', '/api/github/webhook', 'api', async (ctx) => {
    requireAuth(ctx);
    await github.setWebhookConfig(String(ctx.json?.botId || ''));
    ctx.jsonRes(200, await github.webhookInfo());
  });

  router.add('POST', '/webhook/github', 'webhook', async (ctx) => {
    const r = await github.handleWebhook(ctx.body, String(ctx.req.headers['x-hub-signature-256'] || ''), String(ctx.req.headers['x-github-event'] || ''), String(ctx.req.headers['x-github-delivery'] || ''));
    ctx.jsonRes(r.status, r.body);
  }, { rawBody: true });

  // ---------------- SSE 事件流 ----------------
  router.add('GET', '/api/events', 'api', (ctx) => {
    requireAuth(ctx);
    const res = ctx.res;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ts: nowIso() })}\n\n`);
    const unsub = bus.subscribe((ev) => {
      try {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch {
        /* 连接已断开 */
      }
    });
    const ping = setInterval(() => {
      try {
        res.write(`event: ping\ndata: {"ts":"${nowIso()}"}\n\n`);
      } catch {
        /* ignore */
      }
    }, 15_000);
    ping.unref?.();
    const cleanup = () => {
      clearInterval(ping);
      unsub();
    };
    ctx.req.on('close', cleanup);
    ctx.state.hijacked = true;
  });


  // ---------------- 插件运行时 / Skills / 市场（阶段 7 / 14） ----------------
  router.add('GET', '/api/plugins', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, {
      items: plugins.list(),
      mode: plugins.mode(),
      pendingApprovals: plugins.pendingCount(),
      registryUrl: cfg.pluginRegistryUrl,
      calls: plugins.recentCalls(20),
    });
  });

  router.add('PUT', '/api/plugins/security', 'api', async (ctx) => {
    requireAuth(ctx);
    const mode = String(ctx.json?.mode ?? '') as PluginSecurityMode;
    await plugins.setMode(mode);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'plugins.security_mode', resource: mode, ip: ctx.ip });
    ctx.jsonRes(200, { mode: plugins.mode() });
  });

  router.add('GET', '/api/plugins/registry', 'api', async (ctx) => {
    requireAuth(ctx);
    const reg = await plugins.fetchRegistry(ctx.query.get('refresh') === '1');
    ctx.jsonRes(200, { ...reg, installed: plugins.list().map((p) => ({ id: p.id, version: p.version })) });
  });

  router.add('POST', '/api/plugins/install', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      let plugin;
      if (ctx.json?.dir) {
        const dir = path.resolve(String(ctx.json.dir));
        const devRoot = path.join(cfg.dataDir, 'plugin-dev');
        if (plugins.mode() !== 'developer' && !dir.startsWith(devRoot)) {
          throw new HttpError(403, 'LOCAL_INSTALL_FORBIDDEN', '本地目录安装仅限数据目录 plugin-dev 下或开发者模式');
        }
        plugin = await plugins.installFromDir(dir, { source: 'local' });
      } else if (ctx.json?.id) {
        plugin = await plugins.installFromRegistry(String(ctx.json.id), ctx.json.version ? String(ctx.json.version) : undefined);
      } else {
        throw new HttpError(400, 'BAD_REQUEST', '需要 id（市场安装）或 dir（本地目录）');
      }
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'plugin.install', resource: String(ctx.json?.id ?? ctx.json?.dir), ip: ctx.ip, meta: { version: plugin?.version, signed: plugin?.signed } });
      ctx.jsonRes(201, { plugin });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'PLUGIN_INSTALL_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/plugins/:id/enable', 'api', async (ctx) => {
    requireAuth(ctx);
    const plugin = await plugins.enable(ctx.params.id, Boolean(ctx.json?.enabled));
    ctx.jsonRes(200, { plugin });
  });

  router.add('DELETE', '/api/plugins/:id/grants/:permission', 'api', async (ctx) => {
    requireAuth(ctx);
    await plugins.revokeGrant(ctx.params.id, ctx.params.permission);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/plugins/:id/call', 'api', async (ctx) => {
    requireAuth(ctx);
    const result = await plugins.call(ctx.params.id, String(ctx.json?.tool ?? 'default'), ctx.json?.input ?? {}, { requestId: ctx.requestId });
    ctx.jsonRes('ok' in result && result.ok ? 200 : 202, { result });
  });

  router.add('DELETE', '/api/plugins/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await plugins.remove(ctx.params.id);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'plugin.remove', resource: ctx.params.id, ip: ctx.ip });
    ctx.jsonRes(200, { ok: true });
  });

  router.add('GET', '/api/plugins/approvals', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: plugins.listApprovals(100) });
  });

  router.add('POST', '/api/plugins/approvals/:id/approve', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const res = await plugins.decideApproval(ctx.params.id, true, `user:${a.userId}`);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'plugin.approval.approve', resource: ctx.params.id, ip: ctx.ip, outcome: 'ok' });
    ctx.jsonRes(200, res);
  });

  router.add('POST', '/api/plugins/approvals/:id/deny', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const res = await plugins.decideApproval(ctx.params.id, false, `user:${a.userId}`);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'plugin.approval.deny', resource: ctx.params.id, ip: ctx.ip, outcome: 'denied' });
    ctx.jsonRes(200, res);
  });

  router.add('GET', '/api/skills', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: plugins.skills() });
  });
  router.add('GET', '/api/plugins-skills', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: plugins.skills() });
  });

  // ---------------- cloudflared 免登录隧道 ----------------
  router.add('GET', '/api/tunnel/status', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { tunnel: tunnel.status(), logs: tunnel.logs(), autostart: cfg.tunnelAutostart });
  });

  router.add('POST', '/api/tunnel/install', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const binary = await tunnel.installBinary();
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'tunnel.install', resource: binary, ip: ctx.ip });
      ctx.jsonRes(200, { tunnel: tunnel.status(), binary });
    } catch (err) {
      throw new HttpError(502, 'TUNNEL_INSTALL_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/tunnel/start', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const status = await tunnel.start({ autoInstall: ctx.json?.autoInstall !== false });
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'tunnel.start', resource: status.url ?? 'pending', ip: ctx.ip });
      ctx.jsonRes(200, { tunnel: status });
    } catch (err) {
      throw new HttpError(502, 'TUNNEL_START_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/tunnel/stop', 'api', async (ctx) => {
    requireAuth(ctx);
    tunnel.stop();
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'tunnel.stop', ip: ctx.ip });
    ctx.jsonRes(200, { tunnel: tunnel.status() });
  });

  // ---------------- SSH 主机与转发（阶段 4） ----------------
  router.add('GET', '/api/ssh/hosts', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { hosts: ssh.list(), forwards: ssh.forwards() });
  });

  router.add('POST', '/api/ssh/hosts', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const host = await ssh.save(ctx.json ?? {}, v.dek, v.keyVersion);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'ssh.host.save', resource: host.id, ip: ctx.ip });
      ctx.jsonRes(201, { host });
    } catch (err) {
      throw new HttpError(400, 'SSH_HOST_INVALID', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/ssh/hosts/:id', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    requireVault(a.userId);
    await ssh.remove(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/ssh/hosts/:id/test', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const result = await ssh.test(ctx.params.id, v.dek);
      ctx.jsonRes(200, { result });
    } catch (err) {
      throw new HttpError(400, 'SSH_TEST_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/ssh/hosts/:id/exec', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const result = await ssh.exec(ctx.params.id, v.dek, String(ctx.json?.command ?? ''));
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'ssh.exec', resource: ctx.params.id, ip: ctx.ip, meta: { command: String(ctx.json?.command ?? '').slice(0, 200), code: result.code } });
      ctx.jsonRes(200, { result });
    } catch (err) {
      throw new HttpError(400, 'SSH_EXEC_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/ssh/hosts/:id/forwards', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const forward = await ssh.startForward(ctx.params.id, v.dek, {
        localPort: Number(ctx.json?.localPort ?? 0) || undefined,
        remoteHost: String(ctx.json?.remoteHost ?? ''),
        remotePort: Number(ctx.json?.remotePort),
      });
      ctx.jsonRes(201, { forward });
    } catch (err) {
      throw new HttpError(400, 'SSH_FORWARD_FAILED', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/ssh/forwards/:id', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { ok: ssh.stopForward(ctx.params.id) });
  });

  // ---------------- 节点管理 ----------------
  router.add('GET', '/api/nodes', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: nodes.list() });
  });

  router.add('POST', '/api/nodes', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const node = await nodes.save(ctx.json ?? {}, v.dek, v.keyVersion);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'node.save', resource: node.id, ip: ctx.ip });
      ctx.jsonRes(201, { node });
    } catch (err) {
      throw new HttpError(400, 'NODE_INVALID', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/nodes/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await nodes.remove(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/nodes/:id/check', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const result = await nodes.check(ctx.params.id, v.dek);
      ctx.jsonRes(200, { result });
    } catch (err) {
      throw new HttpError(400, 'NODE_CHECK_FAILED', (err as Error).message);
    }
  });

  // ---------------- 连接器 ----------------
  router.add('GET', '/api/connectors', 'api', (ctx) => {
    const a = requireAuth(ctx);
    const v = vault.get(a.userId);
    ctx.jsonRes(200, { items: connectors.list(v?.dek), calls: connectors.recentCalls(30) });
  });

  router.add('POST', '/api/connectors', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const connector = await connectors.save(ctx.json ?? {}, v.dek, v.keyVersion);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'connector.save', resource: connector.id, ip: ctx.ip });
      ctx.jsonRes(201, { connector });
    } catch (err) {
      throw new HttpError(400, 'CONNECTOR_INVALID', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/connectors/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await connectors.remove(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/connectors/:id/test', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const result = await connectors.test(ctx.params.id, v.dek, ctx.requestId);
      ctx.jsonRes(200, { result });
    } catch (err) {
      throw new HttpError(502, 'CONNECTOR_TEST_FAILED', (err as Error).message);
    }
  });

  router.add('POST', '/api/connectors/:id/call', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const result = await connectors.call(ctx.params.id, v.dek, ctx.json ?? {}, ctx.requestId);
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'connector.call', resource: ctx.params.id, ip: ctx.ip, meta: { method: ctx.json?.method ?? 'GET' } });
      ctx.jsonRes(200, { result });
    } catch (err) {
      throw new HttpError(502, 'CONNECTOR_CALL_FAILED', (err as Error).message);
    }
  });

  // ---------------- 告警与预算 ----------------
  router.add('GET', '/api/alerts', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: alerts.list(Number(ctx.query.get('limit') || 100), ctx.query.get('status') || undefined), open: alerts.openCount() });
  });

  router.add('POST', '/api/alerts', 'api', async (ctx) => {
    requireAuth(ctx);
    if (!ctx.json?.title) throw new HttpError(400, 'BAD_REQUEST', '缺少告警标题');
    const alert = await alerts.create({ source: String(ctx.json.source ?? 'manual'), level: ctx.json.level, title: String(ctx.json.title), body: String(ctx.json.body ?? ''), notify: ctx.json.notify !== false });
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'alert.create', resource: alert.id, ip: ctx.ip });
    ctx.jsonRes(201, { alert });
  });

  router.add('POST', '/api/alerts/:id/ack', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      ctx.jsonRes(200, { alert: await alerts.setStatus(ctx.params.id, 'ack') });
    } catch (err) {
      throw new HttpError(404, 'ALERT_NOT_FOUND', (err as Error).message);
    }
  });

  router.add('POST', '/api/alerts/:id/resolve', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      ctx.jsonRes(200, { alert: await alerts.setStatus(ctx.params.id, 'resolved') });
    } catch (err) {
      throw new HttpError(404, 'ALERT_NOT_FOUND', (err as Error).message);
    }
  });

  router.add('GET', '/api/budgets', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { rules: budget.summary() });
  });

  router.add('POST', '/api/budgets', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const rule = await budget.saveRule(ctx.json ?? {});
      ctx.jsonRes(201, { rule });
    } catch (err) {
      throw new HttpError(400, 'BUDGET_INVALID', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/budgets/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await budget.removeRule(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/budgets/evaluate', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await budget.evaluate());
  });

  // ---------------- 保留策略与多目标备份 ----------------
  router.add('GET', '/api/retention', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { policy: retention.policy(), lastRun: db.get('retention_last_run') ?? null });
  });

  router.add('PUT', '/api/retention', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const policy = await retention.setPolicy(ctx.json ?? {});
      ctx.jsonRes(200, { policy });
    } catch (err) {
      throw new HttpError(400, 'RETENTION_INVALID', (err as Error).message);
    }
  });

  router.add('POST', '/api/retention/run', 'api', async (ctx) => {
    requireAuth(ctx);
    const report = await retention.run();
    await db.set('retention_last_run', report.ranAt);
    await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'retention.run', ip: ctx.ip, meta: report.deleted });
    ctx.jsonRes(200, { report });
  });

  router.add('GET', '/api/backup-targets', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { targets: backupTargets.list() });
  });

  router.add('POST', '/api/backup-targets', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const target = await backupTargets.save(ctx.json ?? {});
      await audit.log({ requestId: ctx.requestId, actor: 'admin', action: 'backup_target.save', resource: target.id, ip: ctx.ip });
      ctx.jsonRes(201, { target: backupTargets.list().find((t) => t.id === target.id) });
    } catch (err) {
      throw new HttpError(400, 'BACKUP_TARGET_INVALID', (err as Error).message);
    }
  });

  router.add('DELETE', '/api/backup-targets/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await backupTargets.remove(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('POST', '/api/backup-targets/:id/test', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      ctx.jsonRes(200, { result: await backupTargets.test(ctx.params.id) });
    } catch (err) {
      throw new HttpError(400, 'BACKUP_TARGET_TEST_FAILED', (err as Error).message);
    }
  });

  // ---------------- 终端日志与诊断 ----------------
  router.add('GET', '/api/terminal/logs', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { items: terminal.logs(50), active: terminal.activeCount() });
  });

  router.add('GET', '/api/terminal/logs/:id', 'api', (ctx) => {
    requireAuth(ctx);
    const log = terminal.logDetail(ctx.params.id);
    if (!log) throw new HttpError(404, 'NOT_FOUND', '终端日志不存在');
    ctx.jsonRes(200, { log });
  });

  router.add('GET', '/api/diagnostics', 'api', async (ctx) => {
    requireAuth(ctx);
    const dead = await notifier.deadLetters(1);
    const report = collectDiagnostics({
      version: SERVICE_VERSION,
      cfg,
      db,
      tunnel,
      startedAt,
      extra: {
        plugins: plugins.list().length,
        enabledPlugins: plugins.list().filter((p) => p.enabled).length,
        jobs: scheduler.listJobs().length,
        deadLetters: dead.length,
      },
    });
    ctx.jsonRes(200, { diagnostics: report });
  });

  // ---------------- 模型服务商预设、拉取模型与外部统一网关密钥（v0.3.0） ----------------
  router.add('GET', '/api/providers/presets', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { presets: listPresets() });
  });

  router.add('POST', '/api/providers/:id/fetch-models', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    try {
      const res = await gateway.fetchModels(ctx.params.id, v.dek);
      ctx.jsonRes(200, res);
    } catch (err) {
      throw new HttpError(502, 'FETCH_MODELS_FAILED', (err as Error).message);
    }
  });

  router.add('PUT', '/api/providers/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      const body = ctx.json ?? {};
      const models = body.models !== undefined ? (Array.isArray(body.models) ? body.models.map(String) : String(body.models).split(',').map((s: string) => s.trim()).filter(Boolean)) : undefined;
      ctx.jsonRes(200, { provider: await gateway.updateProviderMeta(ctx.params.id, { label: body.label ? String(body.label) : undefined, models, enabled: body.enabled }) });
    } catch (err) {
      throw new HttpError(400, 'BAD_PROVIDER', (err as Error).message);
    }
  });

  router.add('GET', '/api/gateway-keys', 'api', (ctx) => {
    requireAuth(ctx);
    const port = (server.address() as any)?.port ?? cfg.port;
    const host = cfg.bind === '0.0.0.0' ? (ctx.req.headers.host?.split(':')[0] || '127.0.0.1') : cfg.bind;
    ctx.jsonRes(200, {
      keys: externalGateway.listKeys(),
      endpoints: { openaiBase: `http://${host}:${port}/v1`, anthropicBase: `http://${host}:${port}`, bind: cfg.bind, port },
    });
  });

  router.add('POST', '/api/gateway-keys', 'api', async (ctx) => {
    requireAuth(ctx);
    const key = await externalGateway.createKey(ctx.json?.label ? String(ctx.json.label) : undefined);
    ctx.jsonRes(201, key);
  });

  router.add('DELETE', '/api/gateway-keys/:id', 'api', async (ctx) => {
    requireAuth(ctx);
    await externalGateway.revokeKey(ctx.params.id);
    ctx.jsonRes(200, { ok: true });
  });

  router.add('GET', '/v1/models', 'public', (ctx) => externalGateway.listModels(ctx));
  router.add('POST', '/v1/chat/completions', 'public', (ctx) => externalGateway.chatCompletions(ctx));
  router.add('POST', '/v1/messages', 'public', (ctx) => externalGateway.anthropicMessages(ctx));
  router.add('POST', '/v1/responses', 'public', (ctx) => externalGateway.responses(ctx));

  // ---------------- Octopus 章鱼终端原生登录、云主机与额度池 ----------------
  router.add('GET', '/api/octopus/status', 'api', (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, octopus.status());
  });

  router.add('GET', '/api/octopus/server-meta', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.serverMeta(ctx.query.get('serverUrl') ?? undefined));
  });

  router.add('POST', '/api/octopus/login/device/start', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.startDeviceLogin(ctx.json?.serverUrl, ctx.json?.deviceName));
  });

  router.add('POST', '/api/octopus/login/device/poll', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.pollDeviceLogin(ctx.json?.serverUrl, String(ctx.json?.deviceCode ?? '')));
  });

  router.add('POST', '/api/octopus/login/email/start', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.startEmailLogin(ctx.json ?? {}));
  });

  router.add('POST', '/api/octopus/login/email/verify', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.verifyEmailLogin(ctx.json ?? {}));
  });

  router.add('POST', '/api/octopus/login/oauth/start', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.startOAuthLogin(ctx.json ?? {}));
  });

  router.add('POST', '/api/octopus/import-token', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.importTokens(ctx.json ?? {}));
  });

  router.add('POST', '/api/octopus/logout', 'api', async (ctx) => {
    requireAuth(ctx);
    await octopus.logout();
    ctx.jsonRes(200, { ok: true });
  });

  router.add('GET', '/api/octopus/cloud', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.cloudOverview());
  });

  router.add('POST', '/api/octopus/cloud', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(201, { machine: await octopus.createCloud(ctx.json ?? {}) });
  });

  router.add('POST', '/api/octopus/cloud/:id/action', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, { result: await octopus.cloudAction(ctx.params.id, String(ctx.json?.action ?? 'get')) });
  });

  router.add('POST', '/api/octopus/cloud/:id/preview', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.createPreview(ctx.params.id, Number(ctx.json?.port ?? 3000)));
  });

  router.add('GET', '/api/octopus/billing', 'api', async (ctx) => {
    requireAuth(ctx);
    ctx.jsonRes(200, await octopus.billing());
  });

  router.add('POST', '/api/octopus/connect-ai', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    const res = await octopus.connectAiProvider(v.dek, v.keyVersion, ctx.json?.protocol === 'anthropic' ? 'anthropic' : 'openai');
    ctx.jsonRes(201, { ok: true, providerId: (res.provider as { id: string }).id, modelCount: res.modelCount });
  });

  // ---------------- 额度池 ----------------
  router.add('GET', '/api/quota-pool', 'api', async (ctx) => {
    const a = requireAuth(ctx);
    const v = requireVault(a.userId);
    ctx.jsonRes(200, await quotaPool.getPool(v.dek, { refresh: ctx.query.get('refresh') === '1' }));
  });

  router.add('PUT', '/api/quota-pool/manual', 'api', async (ctx) => {
    requireAuth(ctx);
    try {
      await quotaPool.setManual(String(ctx.json?.providerId ?? ''), ctx.json ?? {});
      ctx.jsonRes(200, { ok: true });
    } catch (err) {
      throw new HttpError(400, 'BAD_QUOTA', (err as Error).message);
    }
  });

  // ---------------- 静态资源 ----------------
  router.add('GET', '/', 'static', (ctx) => serveStatic(ctx, webDir, 'index.html'));
  router.add('GET', '/device', 'static', (ctx) => serveStatic(ctx, webDir, 'index.html'));
  router.add('GET', '/assets/:file', 'static', (ctx) => serveStatic(ctx, webDir, path.join('assets', ctx.params.file)));
  router.add('GET', '/manifest.webmanifest', 'static', (ctx) => serveStatic(ctx, webDir, 'manifest.webmanifest'));
  router.add('GET', '/icons/:file', 'static', (ctx) => serveStatic(ctx, webDir, path.join('icons', ctx.params.file)));
  router.add('GET', '/sw.js', 'static', (ctx) => {
    const full = path.join(webDir, 'sw.js');
    if (!fs.existsSync(full)) throw new HttpError(404, 'NOT_FOUND', '资源不存在');
    ctx.send(200, fs.readFileSync(full), {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
    });
  });

  // ---------------- HTTP 服务器 ----------------
  const server = http.createServer(async (req, res) => {
    const start = Date.now();
    const requestId = uuid('req');
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();
    const ip = ingress.clientIp(req);

    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': requestId, 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...headers });
      res.end(body);
    };
    const jsonRes = (status: number, data: unknown, headers: Record<string, string> = {}) => send(status, JSON.stringify(data), headers);
    const error = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => jsonRes(status, { error: { code, message, ...extra } });

    const ctx: Ctx = {
      req,
      res,
      method,
      pathname: url.pathname,
      url,
      params: {},
      query: url.searchParams,
      requestId,
      ip,
      body: Buffer.alloc(0),
      json: undefined,
      actor: 'anonymous',
      state: {},
      send,
      jsonRes,
      error,
    };

    try {
      if (method === 'OPTIONS') {
        if (url.pathname.startsWith('/v1/')) {
          send(204, '', {
            allow: 'GET,POST,OPTIONS',
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET,POST,OPTIONS',
            'access-control-allow-headers': 'authorization, content-type, x-api-key, anthropic-version',
            'access-control-max-age': '600',
          });
          return;
        }
        send(204, '', { allow: 'GET,POST,PUT,PATCH,DELETE,OPTIONS' });
        return;
      }
      const matched = router.match(method, url.pathname);
      if (!matched) {
        error(404, 'NOT_FOUND', `未找到路由 ${method} ${url.pathname}`);
        return;
      }
      ctx.params = matched.params;
      const route = matched.route;

      // 限流（ADR-005）
      ingress.checkRate(ip, route.group);

      // 认证与 CSRF（API 组）
      if (route.group === 'api') {
        const { token, fromCookie } = resolveToken(req);
        const session = auth.validate(token);
        if (!session) throw new HttpError(401, 'UNAUTHORIZED', '未登录或会话已过期');
        ctx.auth = session;
        ctx.actor = `user:${session.userId}`;
        ingress.checkOrigin(req, fromCookie);
      } else if ((route.group === 'public' || route.group === 'auth' || route.group === 'webhook') && method !== 'GET') {
        // 匿名写接口若携带会话 cookie，同样校验 Origin/CSRF
        const { token, fromCookie } = resolveToken(req);
        if (fromCookie && auth.validate(token)) ingress.checkOrigin(req, true);
      }

      // 请求体
      if (!['GET', 'HEAD'].includes(method)) {
        ctx.body = await readBody(req);
        if (!route.rawBody && ctx.body.length > 0) {
          const ct = String(req.headers['content-type'] ?? '');
          if (ct.includes('application/json') || ctx.body[0] === 0x7b || ctx.body[0] === 0x5b) {
            try {
              ctx.json = JSON.parse(ctx.body.toString('utf8'));
            } catch {
              throw new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON');
            }
          }
        }
      }

      await route.handler(ctx);

      if (!ctx.state.hijacked) {
        logLine({ level: 'info', requestId, method, path: url.pathname, status: res.statusCode, ms: Date.now() - start, ip });
      }
    } catch (err) {
      if (ctx.state.hijacked) return;
      if (err instanceof HttpError) {
        const h: Record<string, string> = err.status === 429 && err.extra?.retryAfter ? { 'retry-after': String(err.extra.retryAfter) } : {};
        jsonRes(err.status, { error: { code: err.code, message: err.message, ...(err.extra ?? {}) } }, h);
      } else if (err instanceof PermissionError) {
        jsonRes(403, { error: { code: 'PERMISSION_DENIED', message: err.message } });
      } else if (err instanceof CryptoError) {
        jsonRes(401, { error: { code: err.code, message: err.message } });
      } else if (err instanceof StateError) {
        jsonRes(409, { error: { code: 'INVALID_STATE', message: err.message } });
      } else if (err instanceof GatewayError) {
        jsonRes(err.code === 'TIMEOUT' ? 504 : 502, { error: { code: `GATEWAY_${err.code}`, message: err.message } });
      } else {
        logLine({ level: 'error', requestId, method, path: url.pathname, msg: (err as Error).message, stack: (err as Error).stack });
        jsonRes(500, { error: { code: 'INTERNAL_ERROR', message: '服务器内部错误', requestId } });
      }
    } finally {
      if (!ctx.state.hijacked) {
        // 请求级慢查询提示
        if (Date.now() - start > 1000) logLine({ level: 'warn', msg: 'slow_request', requestId, path: url.pathname, ms: Date.now() - start });
      }
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  app.server = server;
  terminal.attach(server);

  let housekeeping: NodeJS.Timeout | undefined;
  const runHousekeeping = async () => {
    try {
      await budget.evaluate();
    } catch {
      /* 预算评估失败不影响主流程 */
    }
    try {
      const last = db.get('retention_last_run');
      if (!last || Date.now() - new Date(last).getTime() > 6 * 3600_000) {
        const report = await retention.run();
        await db.set('retention_last_run', report.ranAt);
      }
    } catch {
      /* 清理失败不影响主流程 */
    }
  };

  bots.start();

  app.start = () =>
    new Promise((resolve, reject) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(new HttpError(409, 'PORT_IN_USE', `端口 ${cfg.port} 已被占用，请更换 NEXUS_PORT 或停止占用该端口的进程`));
        } else if (err.code === 'EACCES') {
          reject(new HttpError(403, 'PORT_FORBIDDEN', `无权限监听端口 ${cfg.port}`));
        } else reject(err);
      });
      server.listen(cfg.port, cfg.bind, () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
        if (!housekeeping) {
          housekeeping = setInterval(() => void runHousekeeping(), 60_000);
          housekeeping.unref?.();
        }
        if (cfg.tunnelAutostart) {
          setTimeout(() => void tunnel.autoStart(), 20).unref?.();
        }
        resolve({ port, url: `http://${cfg.bind === '0.0.0.0' ? '127.0.0.1' : cfg.bind}:${port}` });
      });
    });

  app.port = () => {
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  };

  app.close = async () => {
    if (housekeeping) clearInterval(housekeeping);
    bots.stop();
    plugins.close();
    notifier.stop();
    scheduler.stop();
    tunnel.stop();
    ssh.closeAll();
    terminal.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // 关闭所有 SSE 长连接，避免 close 挂起
      server.closeAllConnections?.();
    });
    await db.close();
  };

  return app;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && k !== 'env' && k !== 'webDir') (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

function serveStatic(ctx: Ctx, webDir: string, rel: string): void {
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(webDir, safe);
  if (!full.startsWith(webDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    throw new HttpError(404, 'NOT_FOUND', '资源不存在');
  }
  const ext = path.extname(full).slice(1);
  const mime: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    json: 'application/json; charset=utf-8',
    ico: 'image/x-icon',
    webmanifest: 'application/manifest+json; charset=utf-8',
    woff2: 'font/woff2',
  };
  const headers: Record<string, string> = { 'content-type': mime[ext] ?? 'application/octet-stream', 'cache-control': ext === 'html' ? 'no-cache' : 'public, max-age=60' };
  if (ext === 'html') {
    headers['content-security-policy'] = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; worker-src 'self'";
  }
  ctx.send(200, fs.readFileSync(full), headers);
}
