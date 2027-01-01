import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { ModelGateway, ProviderRow } from './gateway.js';
import { ExternalGateway } from './gateway-external.js';
import { KeyManager } from './keys.js';
import { HttpError } from './http.js';
import { nowIso, uuid } from './util.js';
import { AGENT_CATALOG, AgentSpec, getAgentSpec } from './agent-catalog.js';
import { sha256Hex } from './crypto.js';
import { openSqlite } from './sqlite.js';

interface FileSnapshot {
  path: string;
  existed: boolean;
  base64?: string;
  mode?: number;
  afterSha256?: string;
}

export interface SessionBuildResult {
  agentId: string;
  agentName: string;
  strategy: string;
  dir: string;
  files: string[];
  env: Record<string, string>;
  unsetEnv: string[];
  model: string;
  providerId: string;
  providerLabel: string;
  protocol: string;
  rootUrl: string;
  v1Url: string;
}

const MASK = '********';
const SECRET_KEY_RE = /TOKEN|KEY|SECRET|PASSWORD/i;

export function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = SECRET_KEY_RE.test(k) ? MASK : v;
  return out;
}

function atomicWrite(file: string, content: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.nexus-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* windows */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch { /* windows */ }
}

function findInPath(executables: string[]): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const exe of executables) {
    if (exe.includes('/') || exe.includes('\\')) {
      if (fs.existsSync(exe)) return path.resolve(exe);
      continue;
    }
    for (const d of dirs) {
      for (const ext of exts) {
        const full = path.join(d, exe + ext);
        try {
          fs.accessSync(full, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
          if (fs.statSync(full).isFile()) return full;
        } catch { /* continue */ }
      }
    }
  }
  return undefined;
}

function tomlEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 安全保留用户其他配置段，只替换顶层 model/model_provider 与指定 [model_providers.*] 段 */
export function patchToml(content: string, topKeys: Record<string, string>, section: string, sectionLines: string[]): string {
  const lines = content.split(/\r?\n/);
  const firstSectionIdx = lines.findIndex((l) => /^\s*\[/.test(l));
  const headEnd = firstSectionIdx < 0 ? lines.length : firstSectionIdx;
  const head = lines.slice(0, headEnd);
  const body = lines.slice(headEnd);

  const nextBody: string[] = [];
  let skipping = false;
  for (const line of body) {
    const m = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (m) skipping = m[1].trim() === section || m[1].trim().startsWith(section + '.');
    if (!skipping) nextBody.push(line);
  }

  const nextHead = head.filter((l) => {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(l);
    return !(m && Object.prototype.hasOwnProperty.call(topKeys, m[1]));
  });
  const insertIdx = nextHead.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const keyLines = Object.entries(topKeys).map(([k, v]) => `${k} = ${v}`);
  if (insertIdx < 0) nextHead.push(...keyLines);
  else nextHead.splice(insertIdx, 0, ...keyLines);

  const joined = [...nextHead.filter((l, i, arr) => !(i === arr.length - 1 && l.trim() === '')), '', `[${section}]`, ...sectionLines, '', ...nextBody].join('\n');
  return joined.replace(/\n{3,}/g, '\n\n').trimStart();
}

function readJsonSafe(file: string): Record<string, any> {
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function upsertEnvLine(content: string, key: string, value: string): string {
  const lines = content ? content.split(/\r?\n/).filter((l, i, arr) => !(i === arr.length - 1 && l === '')) : [];
  const out = lines.filter((l) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
    return !(m && m[1] === key);
  });
  out.push(`${key}=${value.replace(/\n/g, '')}`);
  return out.join('\n') + '\n';
}

function codexCatalogJson(model: string, contextWindow = 128000): string {
  return JSON.stringify({
    models: [{
      slug: model,
      display_name: model,
      visibility: 'list',
      priority: 1,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Low' },
        { effort: 'medium', description: 'Medium' },
        { effort: 'high', description: 'High' },
      ],
      context_window: contextWindow,
      effective_context_window_percent: 95,
      shell_type: 'shell_command',
      supported_in_api: true,
      support_verbosity: false,
      truncation_policy: { mode: 'bytes', limit: 10000 },
      experimental_supported_tools: [],
      base_instructions: 'You are Codex, a coding agent running in the Codex CLI. Work in the user workspace, use tools to read, edit and run code, and report results concisely.',
    }],
  }, null, 2);
}

function buildCodexToml(opts: { model: string; v1Url: string; catalogPath?: string; envKey?: string; bearerToken?: string }): string {
  const lines = [
    `name = "NexusControl"`,
    `base_url = "${tomlEscape(opts.v1Url)}"`,
  ];
  if (opts.bearerToken) {
    lines.push(`experimental_bearer_token = "${tomlEscape(opts.bearerToken)}"`);
  } else {
    lines.push(`env_key = "${tomlEscape(opts.envKey || 'NEXUS_GATEWAY_API_KEY')}"`);
  }
  lines.push('wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false');
  const top: Record<string, string> = {
    model_provider: '"nexus"',
    model: `"${tomlEscape(opts.model)}"`,
  };
  if (opts.catalogPath) top.model_catalog_json = `"${tomlEscape(opts.catalogPath)}"`;
  let body = `cli_auth_credentials_store = "file"\n`;
  for (const [k, v] of Object.entries(top)) body += `${k} = ${v}\n`;
  body += `\n[model_providers.nexus]\n${lines.join('\n')}\n`;
  return body;
}

function dshApiType(protocol: string): string {
  if (protocol === 'anthropic') return 'anthropic-messages';
  return 'openai-completions';
}

function dshProviderObj(model: string, provider: ProviderRow, root: string, v1: string) {
  const isAnth = provider.protocol === 'anthropic';
  return {
    displayName: 'NexusControl Gateway',
    apiKeyEnv: 'NEXUS_GATEWAY_API_KEY',
    api: dshApiType(provider.protocol),
    baseURL: isAnth ? root : v1,
    models: Array.from(new Set([model, ...(JSON.parse(provider.models || '[]') as string[]).slice(0, 32)])).map((id) => ({
      id, name: id, contextWindow: 131072, maxTokens: 32768,
    })),
  };
}

function upsertDshPatch(existingYaml: string, rowId: string, patchObj: Record<string, unknown>, mergeProviders = false): string {
  let rows: any[] = [];
  try {
    const parsed = YAML.parse(existingYaml || '[]');
    if (Array.isArray(parsed)) rows = parsed.filter((r) => r && typeof r === 'object');
  } catch { rows = []; }
  const idx = rows.findIndex((r) => r.id === rowId);
  if (idx >= 0) {
    const cur = rows[idx];
    if (mergeProviders && patchObj.providers) {
      cur.config = { ...(cur.config || {}), providers: { ...(cur.config?.providers || {}), ...(patchObj.providers as object) } };
    } else {
      cur.config = { ...(cur.config || {}), ...(patchObj.config || patchObj) };
    }
    rows[idx] = { id: rowId, config: cur.config };
  } else {
    rows.push({ id: rowId, config: patchObj.providers ? { providers: patchObj.providers } : (patchObj.config || patchObj) });
  }
  return YAML.stringify(rows);
}

export class AgentTakeoverService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly gateway: ModelGateway,
    private readonly externalGateway: ExternalGateway,
    private readonly keys: KeyManager,
    private readonly getVault: () => { userId: number; dek: Buffer; keyVersion?: number } | undefined,
    private readonly getPort: () => number,
  ) {}

  catalog(): AgentSpec[] {
    return AGENT_CATALOG;
  }

  listNativeTakeovers() {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM agent_takeovers ORDER BY created_at DESC LIMIT 100').all() as any[]);
    return rows.map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      mode: r.mode,
      providerId: r.provider_id,
      model: r.model,
      active: Boolean(r.active),
      createdAt: r.created_at,
      restoredAt: r.restored_at,
      files: (JSON.parse(r.files || '[]') as FileSnapshot[]).map((f) => f.path),
      meta: JSON.parse(r.meta || '{}'),
    }));
  }

  scan() {
    const activeNative = new Map<string, string>();
    for (const t of this.listNativeTakeovers()) {
      if (t.active) activeNative.set(t.agentId, t.id);
    }
    return AGENT_CATALOG.map((spec) => {
      const exe = findInPath(spec.executables);
      let version = '';
      if (exe) {
        const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 3500, shell: process.platform === 'win32' });
        version = String(r.stdout || r.stderr || '').trim().split('\n')[0]?.slice(0, 80) ?? '';
      }
      let adapterFound: string | undefined;
      if (spec.acp?.mode === 'adapter' && spec.acp.executable) adapterFound = findInPath([spec.acp.executable]);
      return {
        ...spec,
        installed: Boolean(exe),
        executable: exe || null,
        version: version || null,
        acpAvailable: spec.acp ? (spec.acp.mode === 'native' ? Boolean(exe) : Boolean(adapterFound || exe || findInPath(['npx']))) : false,
        adapterExecutable: adapterFound || null,
        nativeTakeoverId: activeNative.get(spec.id) || null,
      };
    });
  }

  resolveExecutable(agentId: string, override?: string): string | undefined {
    if (override && override.trim()) return override.trim();
    const spec = getAgentSpec(agentId);
    if (!spec) return undefined;
    return findInPath(spec.executables);
  }

  private chooseProvider(opts: { providerId?: string; protocol?: 'openai' | 'anthropic' }): ProviderRow {
    const providers = this.db.read((d) => d.prepare('SELECT * FROM providers WHERE enabled = 1 ORDER BY created_at').all() as ProviderRow[]);
    if (opts.providerId) {
      const p = providers.find((x) => x.id === opts.providerId || x.name === opts.providerId);
      if (!p) throw new HttpError(404, 'PROVIDER_NOT_FOUND', '指定的模型供应商不存在或未启用');
      return p;
    }
    const want = opts.protocol || 'openai';
    const match = providers.find((p) => p.protocol === (want === 'anthropic' ? 'anthropic' : 'openai')) || providers[0];
    if (!match) throw new HttpError(400, 'NO_PROVIDER', '尚未配置任何启用的模型供应商，请先在「模型与协议」页添加供应商并填写 API Key');
    return match;
  }

  /** 异步版本：首次自动生成接管专用网关密钥并用 DEK 加密入库 */
  private async gatewayAccessAsync(): Promise<{ root: string; token: string }> {
    const v = this.getVault();
    if (!v) throw new HttpError(503, 'VAULT_LOCKED', '密钥库未解锁：请先登录控制台一次以解锁模型密钥');
    const port = this.getPort() || this.cfg.port || 8080;
    const root = `http://127.0.0.1:${port}`;
    const credId = this.db.get('agent_gateway_cred_id');
    if (credId) {
      const existing = await this.keys.readCredential(v.dek, credId);
      if (existing && this.externalGateway.verifyToken(existing)) return { root, token: existing };
    }
    const created = await this.externalGateway.createKey('Agent 接管专用密钥（自动生成）');
    const newCredId = await this.keys.saveCredential(v.dek, v.keyVersion ?? 1, {
      name: 'Agent 接管网关密钥',
      kind: 'gateway_key',
      provider: 'internal',
      secret: created.token,
    });
    await this.db.set('agent_gateway_cred_id', newCredId);
    return { root, token: created.token };
  }

  private buildProviderModel(input: { agentId: string; providerId?: string; model?: string; protocol?: 'openai' | 'anthropic' }) {
    const spec = getAgentSpec(input.agentId);
    if (!spec) throw new HttpError(404, 'AGENT_NOT_FOUND', `未知智能体 ${input.agentId}`);
    const provider = this.chooseProvider({ providerId: input.providerId, protocol: input.protocol || spec.defaultProtocol });
    const models = JSON.parse(provider.models || '[]') as string[];
    const model = (input.model && input.model.trim()) || models[0] || '';
    if (!model) throw new HttpError(400, 'NO_MODEL', `供应商 ${provider.label} 未配置模型列表，请先拉取或添加模型`);
    return { spec, provider, model };
  }

  /** 会话接管（隔离配置目录/环境变量，不触碰用户 ~/.claude ~/.codex 等原文件） */
  async buildSession(input: { agentId: string; providerId?: string; model?: string; protocol?: 'openai' | 'anthropic'; baseUrl?: string }): Promise<SessionBuildResult> {
    const { spec, provider, model } = this.buildProviderModel(input);
    const { root: defaultRoot, token } = await this.gatewayAccessAsync();
    const root = (input.baseUrl?.trim() || defaultRoot).replace(/\/+$/, '');
    const v1 = root.endsWith('/v1') ? root : `${root}/v1`;
    const keyHash = crypto.createHash('sha256').update(`${provider.id}:${model}:${root}`).digest('hex').slice(0, 14);
    const dir = path.join(this.cfg.dataDir, 'agent-homes', spec.id, keyHash);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const env: Record<string, string> = { NEXUS_AGENT_ID: spec.id, NEXUS_MANAGED_SESSION: '1' };
    const unsetEnv: string[] = [...(spec.unsetEnv ?? [])];
    const files: string[] = [];
    const write = (p: string, content: string) => { atomicWrite(p, content, 0o600); files.push(p); };

    switch (spec.sessionStrategy) {
      case 'claude': {
        const cfgDir = path.join(dir, 'claude');
        env.CLAUDE_CONFIG_DIR = cfgDir;
        env.ANTHROPIC_BASE_URL = root;
        env.ANTHROPIC_AUTH_TOKEN = token;
        env.ANTHROPIC_MODEL = model;
        env.ANTHROPIC_DEFAULT_MODEL = model;
        env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
        env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
        env.ANTHROPIC_API_KEY = '';
        break;
      }
      case 'codex': {
        const codexHome = path.join(dir, 'codex-home');
        const catalogPath = path.join(codexHome, 'catalog.json');
        write(catalogPath, codexCatalogJson(model));
        write(path.join(codexHome, 'config.toml'), buildCodexToml({ model, v1Url: v1, catalogPath, envKey: 'NEXUS_GATEWAY_API_KEY' }));
        env.CODEX_HOME = codexHome;
        env.NEXUS_GATEWAY_API_KEY = token;
        break;
      }
      case 'zcode': {
        const apiType = provider.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions';
        const file = path.join(dir, 'provider_config.json');
        const doc = {
          schemaVersion: 1,
          config: {
            providerConfigRules: {
              providerRules: [{
                providerId: 'nexus',
                providerName: 'NexusControl Gateway',
                config: {
                  group: 'standard-personal',
                  access: { type: 'api-key', apiKey: token },
                  api: { type: apiType, baseUrl: apiType === 'anthropic-messages' ? root : v1 },
                  personalModelIds: [model],
                },
              }],
            },
            modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
            defaultModelSelection: { providerId: 'nexus', modelId: model },
          },
        };
        write(file, JSON.stringify(doc, null, 2));
        env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = file;
        env.ZCODE_DATA_BASE_DIR = path.join(dir, 'zcode-data');
        break;
      }
      case 'codebuddy': {
        const cbDir = path.join(dir, 'codebuddy');
        write(path.join(cbDir, 'models.json'), JSON.stringify({ models: [{ name: model, id: model, vendor: 'NexusControl', url: `${v1}/chat/completions`, apiKey: token, supportsToolCall: true }] }, null, 2));
        write(path.join(cbDir, 'settings.json'), JSON.stringify({ model }, null, 2));
        env.CODEBUDDY_CONFIG_DIR = cbDir;
        break;
      }
      case 'deepseek-harness': {
        const dshHome = path.join(dir, 'dsh');
        const pObj = dshProviderObj(model, provider, root, v1);
        write(path.join(dshHome, 'cordis.patch.yml'), YAML.stringify([
          { id: 'llm-pi-ai', config: { providers: { nexus: pObj } } },
          { id: 'agent-default-model', config: { provider: 'nexus', model } },
        ]));
        write(path.join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'), YAML.stringify([{ id: 'acp', config: { provider: 'nexus', model } }]));
        write(path.join(dshHome, '.env'), `NEXUS_GATEWAY_API_KEY=${token}\n`);
        env.DSH_HOME = dshHome;
        env.NEXUS_GATEWAY_API_KEY = token;
        env.DEEPSEEK_API_KEY = token;
        if (provider.protocol === 'anthropic') env.DEEPSEEK_BASE_URL = root;
        break;
      }
      case 'opencode': {
        const xdg = path.join(dir, 'xdg');
        const models: Record<string, unknown> = {};
        for (const m of Array.from(new Set([model, ...(JSON.parse(provider.models || '[]') as string[]).slice(0, 32)]))) models[m] = { name: m };
        write(path.join(xdg, 'opencode', 'opencode.json'), JSON.stringify({
          $schema: 'https://opencode.ai/config.json',
          provider: { nexus: { name: 'NexusControl', npm: '@ai-sdk/openai-compatible', options: { baseURL: v1, apiKey: token }, models } },
          model: `nexus/${model}`,
          small_model: `nexus/${model}`,
        }, null, 2));
        env.XDG_CONFIG_HOME = xdg;
        break;
      }
      default: {
        const bEnv = spec.baseUrlEnv || 'OPENAI_BASE_URL';
        const kEnv = spec.apiKeyEnv || 'OPENAI_API_KEY';
        env[bEnv] = v1;
        env[kEnv] = token;
        if (spec.modelEnv) env[spec.modelEnv] = model;
        Object.assign(env, spec.extraEnv ?? {});
      }
    }

    return {
      agentId: spec.id,
      agentName: spec.name,
      strategy: spec.sessionStrategy,
      dir,
      files,
      env,
      unsetEnv,
      model,
      providerId: provider.id,
      providerLabel: provider.label,
      protocol: provider.protocol,
      rootUrl: root,
      v1Url: v1,
    };
  }

  /** 生成可直接 spawn 的环境变量（移除旧冲突变量） */
  launchEnv(session: SessionBuildResult, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const env: Record<string, string> = { ...base } as Record<string, string>;
    for (const k of session.unsetEnv) delete env[k];
    if (session.strategy === 'claude') { delete env.ANTHROPIC_API_KEY; }
    return { ...env, ...session.env };
  }

  /** 预览会话接管配置（脱敏返回前端） */
  async previewSession(input: { agentId: string; providerId?: string; model?: string; baseUrl?: string }) {
    const s = await this.buildSession(input);
    return {
      agentId: s.agentId,
      agentName: s.agentName,
      strategy: s.strategy,
      dir: s.dir,
      files: s.files,
      model: s.model,
      providerId: s.providerId,
      providerLabel: s.providerLabel,
      rootUrl: s.rootUrl,
      v1Url: s.v1Url,
      env: sanitizeEnv(s.env),
      unsetEnv: s.unsetEnv,
      note: '会话接管只作用于由 NexusControl 启动的进程，不修改你的 ~/.claude、~/.codex、~/.zcode 等原生配置。',
    };
  }

  /** 原生配置接管：写入真实客户端配置文件，完整备份原字节，可随时还原 */
  async applyNative(input: { agentId: string; providerId?: string; model?: string; homeDir?: string }): Promise<{ id: string; files: string[] }> {
    const spec = getAgentSpec(input.agentId);
    if (!spec || !spec.nativeSupported) throw new HttpError(400, 'NATIVE_UNSUPPORTED', `${input.agentId} 暂不支持原生配置写入接管，请使用会话隔离接管`);
    const existingActive = this.listNativeTakeovers().find((t) => t.active && t.agentId === input.agentId);
    if (existingActive) throw new HttpError(409, 'ALREADY_TAKEN_OVER', `该智能体已有生效中的原生接管（${existingActive.id}），请先解除接管再重新配置`);

    const session = await this.buildSession({ agentId: input.agentId, providerId: input.providerId, model: input.model });
    // 原生接管配置文件内嵌凭证，不依赖用户终端临时环境变量
    const token = await this.extractGatewayToken();
    const root = session.rootUrl;
    const v1 = session.v1Url;
    const model = session.model;
    const home = input.homeDir ? path.resolve(input.homeDir) : os.homedir();
    const envDir = (name: string, fallback: string) => process.env[name] && !input.homeDir ? path.resolve(process.env[name]!) : path.join(home, fallback);

    const writes: { file: string; produce: () => string }[] = [];
    const pushJson = (file: string, fn: (cur: Record<string, any>) => unknown) => writes.push({ file, produce: () => JSON.stringify(fn(readJsonSafe(file)), null, 2) + '\n' });

    switch (input.agentId) {
      case 'claude': {
        const dir = envDir('CLAUDE_CONFIG_DIR', '.claude');
        pushJson(path.join(dir, 'settings.json'), (cur) => ({
          ...cur,
          env: {
            ...(cur.env || {}),
            ANTHROPIC_BASE_URL: root,
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_API_KEY: '',
            ANTHROPIC_MODEL: model,
            ANTHROPIC_DEFAULT_MODEL: model,
            ANTHROPIC_DEFAULT_OPUS_MODEL: model,
            ANTHROPIC_DEFAULT_SONNET_MODEL: model,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
          },
        }));
        break;
      }
      case 'codex': {
        const dir = envDir('CODEX_HOME', '.codex');
        const file = path.join(dir, 'config.toml');
        const orig = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const patched = patchToml(orig, { model_provider: '"nexus"', model: `"${tomlEscape(model)}"` }, 'model_providers.nexus', [
          'name = "NexusControl"',
          `base_url = "${tomlEscape(v1)}"`,
          `experimental_bearer_token = "${tomlEscape(token)}"`,
          'wire_api = "responses"',
          'requires_openai_auth = false',
          'supports_websockets = false',
        ]);
        writes.push({ file, produce: () => patched });
        break;
      }
      case 'codebuddy': {
        const dir = envDir('CODEBUDDY_CONFIG_DIR', '.codebuddy');
        pushJson(path.join(dir, 'models.json'), (cur) => {
          const arr = Array.isArray(cur.models) ? cur.models : [];
          const rest = arr.filter((m: any) => m && m.id !== model);
          rest.push({ name: `Nexus: ${model}`, id: model, vendor: 'NexusControl', url: `${v1}/chat/completions`, apiKey: token, supportsToolCall: true });
          return { ...cur, models: rest };
        });
        pushJson(path.join(dir, 'settings.json'), (cur) => ({ ...cur, model }));
        break;
      }
      case 'deepseek-harness': {
        const dir = envDir('DSH_HOME', '.dsh');
        const pObj = dshProviderObj(model, { protocol: session.protocol } as ProviderRow, root, v1);
        const homePatchFile = path.join(dir, 'cordis.patch.yml');
        const homeOrig = fs.existsSync(homePatchFile) ? fs.readFileSync(homePatchFile, 'utf8') : '';
        writes.push({
          file: homePatchFile,
          produce: () => {
            let yamlText = upsertDshPatch(homeOrig, 'llm-pi-ai', { providers: { nexus: pObj } }, true);
            yamlText = upsertDshPatch(yamlText, 'agent-default-model', { config: { provider: 'nexus', model } });
            return yamlText;
          },
        });
        const acpFile = path.join(dir, 'profiles', 'acp', 'cordis.patch.yml');
        const acpOrig = fs.existsSync(acpFile) ? fs.readFileSync(acpFile, 'utf8') : '';
        writes.push({ file: acpFile, produce: () => upsertDshPatch(acpOrig, 'acp', { config: { provider: 'nexus', model } }) });
        const envFile = path.join(dir, '.env');
        const envOrig = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
        writes.push({ file: envFile, produce: () => upsertEnvLine(envOrig, 'NEXUS_GATEWAY_API_KEY', token) });
        break;
      }
      case 'zcode': {
        const file = input.homeDir
          ? path.join(home, '.zcode', 'v2', 'provider_config.json')
          : (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(home, '.zcode', 'v2', 'provider_config.json'));
        const apiType = session.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions';
        pushJson(file, (cur) => {
          const cfg = cur.config && typeof cur.config === 'object' ? cur.config : {};
          const rules = cfg.providerConfigRules?.providerRules;
          const list = Array.isArray(rules) ? rules.filter((r: any) => r?.providerId !== 'nexus') : [];
          list.push({
            providerId: 'nexus',
            providerName: 'NexusControl Gateway',
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey: token },
              api: { type: apiType, baseUrl: apiType === 'anthropic-messages' ? root : v1 },
              personalModelIds: [model],
            },
          });
          return {
            ...cur,
            schemaVersion: 1,
            config: {
              ...cfg,
              providerConfigRules: { ...(cfg.providerConfigRules || {}), providerRules: list },
              modelConfigRules: cfg.modelConfigRules || { providerModelRules: [], manualProviderModelRules: [] },
              defaultModelSelection: { providerId: 'nexus', modelId: model },
            },
          };
        });
        break;
      }
      case 'opencode': {
        const dir = process.env.XDG_CONFIG_HOME && !input.homeDir ? path.join(process.env.XDG_CONFIG_HOME, 'opencode') : path.join(home, '.config', 'opencode');
        pushJson(path.join(dir, 'opencode.json'), (cur) => {
          const providers = { ...(cur.provider || {}) };
          providers.nexus = { name: 'NexusControl', npm: '@ai-sdk/openai-compatible', options: { baseURL: v1, apiKey: token }, models: { [model]: { name: model } } };
          return { $schema: cur.$schema || 'https://opencode.ai/config.json', ...cur, provider: providers, model: `nexus/${model}` };
        });
        break;
      }
      default:
        throw new HttpError(400, 'NATIVE_UNSUPPORTED', '该智能体不支持原生配置写入');
    }

    const snapshots: FileSnapshot[] = writes.map((w) => {
      const existed = fs.existsSync(w.file);
      return { path: w.file, existed, base64: existed ? fs.readFileSync(w.file).toString('base64') : undefined, mode: existed ? (fs.statSync(w.file).mode & 0o777) : undefined };
    });
    for (const w of writes) atomicWrite(w.file, w.produce(), 0o600);
    snapshots.forEach((s) => { s.afterSha256 = sha256Hex(fs.readFileSync(s.path)); });

    const id = uuid('tko');
    const now = nowIso();
    const record = { id, agentId: input.agentId, providerId: session.providerId, model, gatewayRoot: root };
    await this.db.write((d) =>
      d.prepare('INSERT INTO agent_takeovers (id, agent_id, mode, provider_id, model, files, meta, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
        .run(id, input.agentId, 'native', session.providerId, model, JSON.stringify(snapshots), JSON.stringify({ ...record, filesPlanned: writes.map((w) => w.file) }), now),
    );
    return { id, files: snapshots.map((s) => s.path) };
  }

  private async extractGatewayToken(): Promise<string> {
    const v = this.getVault();
    if (!v) throw new HttpError(503, 'VAULT_LOCKED', '密钥库未解锁');
    const credId = this.db.get('agent_gateway_cred_id');
    if (credId) {
      const t = await this.keys.readCredential(v.dek, credId);
      if (t && this.externalGateway.verifyToken(t)) return t;
    }
    await this.gatewayAccessAsync();
    const c2 = this.db.get('agent_gateway_cred_id')!;
    const t2 = await this.keys.readCredential(v.dek, c2);
    if (!t2) throw new HttpError(500, 'TOKEN_MISSING', '无法创建接管网关密钥');
    return t2;
  }

  async restoreNative(id: string): Promise<{ ok: true; restoredFiles: string[] }> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM agent_takeovers WHERE id = ?').get(id) as any);
    if (!row) throw new HttpError(404, 'TAKEOVER_NOT_FOUND', '接管记录不存在');
    if (!row.active) return { ok: true, restoredFiles: [] };
    const snapshots = JSON.parse(row.files || '[]') as FileSnapshot[];
    const restored: string[] = [];
    for (const s of snapshots) {
      restoreSnapshot(s);
      restored.push(s.path);
    }
    await this.db.write((d) => d.prepare('UPDATE agent_takeovers SET active = 0, restored_at = ? WHERE id = ?').run(nowIso(), id));
    return { ok: true, restoredFiles: restored };
  }
}

function restoreSnapshot(s: FileSnapshot): void {
  if (s.existed) {
    fs.mkdirSync(path.dirname(s.path), { recursive: true });
    fs.writeFileSync(s.path, Buffer.from(s.base64 || '', 'base64'), { mode: s.mode ?? 0o600 });
    try { fs.chmodSync(s.path, s.mode ?? 0o600); } catch { /* ignore */ }
  } else if (fs.existsSync(s.path)) {
    // 仅当文件仍是我们写入的内容时才删除，避免误删用户后续手工修改
    if (!s.afterSha256 || sha256Hex(fs.readFileSync(s.path)) === s.afterSha256) {
      fs.rmSync(s.path, { force: true });
    }
  }
}

/** CLI 离线恢复（nexuscontrol restore-providers）：不需要解锁金库，直接读取数据库中的文件快照 */
export async function restoreAllNativeFiles(dataDir: string): Promise<{ checked: number; restored: number }> {
  const dbFile = path.join(dataDir, 'nexus.db');
  if (!fs.existsSync(dbFile)) return { checked: 0, restored: 0 };
  const raw = openSqlite(dbFile);
  try {
    const hasTable = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_takeovers'").get();
    if (!hasTable) return { checked: 0, restored: 0 };
    const rows = raw.prepare('SELECT id, files FROM agent_takeovers WHERE active = 1').all() as { id: string; files: string }[];
    const now = new Date().toISOString();
    for (const r of rows) {
      const snaps = JSON.parse(r.files || '[]') as FileSnapshot[];
      for (const s of snaps) {
        try { restoreSnapshot(s); } catch { /* continue */ }
      }
      raw.prepare('UPDATE agent_takeovers SET active = 0, restored_at = ? WHERE id = ?').run(now, r.id);
    }
    return { checked: rows.length, restored: rows.length };
  } finally {
    raw.close();
  }
}
