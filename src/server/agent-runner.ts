import fs from 'node:fs';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';
import { nowIso, uuid } from './util.js';
import { AGENT_CATALOG, getAgentSpec } from './agent-catalog.js';
import { AgentTakeoverService, SessionBuildResult, sanitizeEnv } from './agent-takeover.js';

export interface AcpRunResult {
  text: string;
  stopReason: string;
  sessionId: string;
  toolCalls: string[];
}

/** 在授权目录内做 realpath 包含校验，防止 ../ 越权访问 */
export function assertWithinRoots(target: string, roots: string[]): string {
  const abs = path.resolve(target);
  if (!roots.length) {
    try { return fs.realpathSync(abs); } catch { return abs; }
  }
  let existing = abs;
  const missing: string[] = [];
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  let baseReal: string;
  try { baseReal = fs.realpathSync(existing); } catch { throw new HttpError(400, 'CWD_NOT_FOUND', `无法解析路径：${target}`); }
  const real = missing.length ? path.join(baseReal, ...missing) : baseReal;
  const allowed = roots.some((r) => {
    try {
      const rr = fs.realpathSync(path.resolve(r));
      return real === rr || real.startsWith(rr + path.sep);
    } catch { return false; }
  });
  if (!allowed) throw new HttpError(403, 'PATH_NOT_AUTHORIZED', `目录 ${real} 不在 BOT/智能体授权工作目录内`);
  return real;
}

/** 运行一次 ACP v1 会话（initialize -> session/new -> session/prompt），自动处理权限请求与客户端文件读写 */
export async function runAcpSession(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  timeoutMs?: number;
  permissionMode?: string;
  onUpdate?: (text: string) => void;
}): Promise<AcpRunResult> {
  return new Promise<AcpRunResult>((resolve, reject) => {
    const child = spawn(opts.command, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    let buf = '';
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    let sessionId = '';
    let textOut = '';
    const toolCalls: string[] = [];
    let settled = false;
    let lastStderr = '';

    const finish = (err: Error | null, value?: AcpRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref?.();
      if (err) reject(err); else resolve(value!);
    };

    const timer = setTimeout(() => finish(new Error(`ACP 会话超时（${Math.round((opts.timeoutMs ?? 240000) / 1000)}s）`)), opts.timeoutMs ?? 240000);

    const sendRaw = (obj: unknown) => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n');
    };
    const request = (method: string, params: unknown) => new Promise<any>((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });

    const handleLine = (line: string) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && pending.has(Number(msg.id))) {
        const p = pending.get(Number(msg.id))!;
        pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(msg.error.message || 'ACP RPC 错误')); else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'session/update') {
        const u = msg.params?.update || {};
        const kind = u.sessionUpdate || u.type;
        if (kind === 'agent_message_chunk' || kind === 'agent_message') {
          const c = u.content;
          const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => x?.text || '').join('') : (c?.text || '');
          if (t) { textOut += t; opts.onUpdate?.(textOut); }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          if (u.title) toolCalls.push(String(u.title).slice(0, 120));
        }
        return;
      }
      if (msg.id !== undefined && msg.method) {
        // 服务端 -> 客户端请求
        if (msg.method === 'session/request_permission') {
          const optsList: any[] = msg.params?.options || [];
          const readOnly = opts.permissionMode === 'read_only' || opts.permissionMode === 'plan';
          const preferred = readOnly
            ? optsList.find((o) => /reject|deny/i.test(String(o.kind || o.name || ''))) || optsList[optsList.length - 1]
            : optsList.find((o) => /allow_once/i.test(String(o.kind || ''))) || optsList.find((o) => /allow/i.test(String(o.kind || o.name || ''))) || optsList[0];
          sendRaw({ jsonrpc: '2.0', id: msg.id, result: { outcome: preferred ? { outcome: 'selected', optionId: preferred.optionId || preferred.id } : { outcome: 'cancelled' } } });
          return;
        }
        if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file') {
          try {
            const target = assertWithinRoots(String(msg.params?.path || ''), [opts.cwd]);
            if (msg.method === 'fs/read_text_file') {
              sendRaw({ jsonrpc: '2.0', id: msg.id, result: { content: fs.readFileSync(target, 'utf8') } });
            } else {
              if (opts.permissionMode === 'read_only') throw new Error('只读权限模式下禁止写入');
              fs.writeFileSync(target, String(msg.params?.content ?? ''), 'utf8');
              sendRaw({ jsonrpc: '2.0', id: msg.id, result: null });
            }
          } catch (e) {
            sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: (e as Error).message } });
          }
          return;
        }
        sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not supported: ${msg.method}` } });
      }
    };

    child.stdout?.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handleLine(line);
      }
    });
    child.stderr?.on('data', (d: Buffer) => { lastStderr = (lastStderr + d.toString('utf8')).slice(-2000); });
    child.on('error', (e) => finish(e));
    child.on('exit', (code) => {
      if (!settled) finish(new Error(`ACP 进程提前退出（code=${code}）：${lastStderr.slice(-300) || textOut.slice(-300)}`));
    });

    void (async () => {
      try {
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: opts.permissionMode !== 'read_only' }, terminal: false },
          clientInfo: { name: 'nexuscontrol', title: 'NexusControl', version: '0.4.0' },
        });
        const sess = await request('session/new', { cwd: opts.cwd, mcpServers: [] });
        sessionId = String(sess?.sessionId || sess?.id || '');
        if (!sessionId) throw new Error('ACP session/new 未返回 sessionId');
        void init;
        const pr = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: opts.prompt }] });
        finish(null, { text: textOut.trim(), stopReason: String(pr?.stopReason || pr?.stop_reason || 'end_turn'), sessionId, toolCalls: toolCalls.slice(0, 50) });
      } catch (e) {
        finish(new Error(`${(e as Error).message}${lastStderr ? `；stderr: ${lastStderr.slice(-200)}` : ''}`));
      }
    })();
  });
}

export interface AgentRunRecord {
  id: string;
  agentId: string;
  surface: 'cli' | 'acp';
  model: string;
  providerId: string;
  cwd: string;
  status: 'running' | 'done' | 'error' | 'stopped';
  output: string;
  stderr: string;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  envPreview: Record<string, string>;
  command: string;
  args: string[];
}

export class AgentRunnerService {
  private runs = new Map<string, AgentRunRecord & { proc?: ChildProcess }>();

  constructor(
    private readonly cfg: AppConfig,
    private readonly takeover: AgentTakeoverService,
  ) {}

  list() {
    return [...this.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100).map(({ proc: _p, ...r }) => ({ ...r, output: r.output.slice(-12000), stderr: r.stderr.slice(-2000) }));
  }

  get(id: string) {
    const r = this.runs.get(id);
    if (!r) return undefined;
    const { proc: _p, ...rest } = r;
    return { ...rest, output: rest.output.slice(-60000), stderr: rest.stderr.slice(-8000) };
  }

  stop(id: string): boolean {
    const r = this.runs.get(id);
    if (!r) return false;
    if (r.status === 'running') {
      r.status = 'stopped';
      r.finishedAt = nowIso();
      if (r.proc) {
        try { process.kill(-r.proc.pid!, 'SIGTERM'); } catch { try { r.proc.kill('SIGTERM'); } catch { /* ignore */ } }
      }
    }
    return true;
  }

  async start(opts: {
    agentId: string;
    prompt: string;
    cwd?: string;
    providerId?: string;
    model?: string;
    surface?: 'cli' | 'acp';
    command?: string;
    args?: string[];
    timeoutMs?: number;
    permissionMode?: string;
    session?: SessionBuildResult;
  }): Promise<AgentRunRecord> {
    if (!opts.prompt || !opts.prompt.trim()) throw new HttpError(400, 'EMPTY_PROMPT', '任务提示词不能为空');
    const spec = getAgentSpec(opts.agentId);
    if (!spec && !opts.command) throw new HttpError(404, 'AGENT_NOT_FOUND', `未知智能体 ${opts.agentId}`);
    const cwd = assertWithinRoots(opts.cwd || this.cfg.dataDir, []);
    let session = opts.session;
    if (!session) {
      try {
        session = await this.takeover.buildSession({ agentId: opts.agentId, providerId: opts.providerId, model: opts.model });
      } catch (err) {
        // 自定义命令（如测试脚本/独立二进制）且未显式指定供应商时，允许不依赖模型网关直接拉起
        if (!opts.command || opts.providerId) throw err;
        session = {
          agentId: opts.agentId, agentName: spec?.name || opts.agentId, strategy: 'env', dir: cwd, files: [],
          env: { NEXUS_AGENT_ID: opts.agentId, NEXUS_MANAGED_SESSION: '1' }, unsetEnv: [],
          model: opts.model || 'local', providerId: '', providerLabel: 'local', protocol: 'openai' as const, rootUrl: '', v1Url: '',
        };
      }
    }
    const env = this.takeover.launchEnv(session);
    const surface: 'cli' | 'acp' = opts.surface || (opts.command ? 'cli' : (spec?.acp && opts.args === undefined && spec.acp.mode === 'native' ? 'acp' : 'cli'));

    const id = uuid('arun');
    const rec: AgentRunRecord & { proc?: ChildProcess } = {
      id, agentId: opts.agentId, surface, model: session.model, providerId: session.providerId, cwd,
      status: 'running', output: '', stderr: '', exitCode: null, startedAt: nowIso(), finishedAt: null,
      envPreview: sanitizeEnv(session.env), command: '', args: [],
    };
    this.runs.set(id, rec);
    const logDir = path.join(this.cfg.dataDir, 'agent-runs');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `${id}.log`);
    const writeLog = (line: string) => { try { fs.appendFileSync(logFile, line); } catch { /* ignore */ } };
    writeLog(`# NexusControl Agent Run ${id}\n# Agent: ${session.agentName} (${surface}) | Model: ${session.model} | Provider: ${session.providerLabel}\n# CWD: ${cwd}\n\n`);

    if (surface === 'acp') {
      let command = opts.command || '';
      let args = opts.args ? [...opts.args] : [];
      if (!command) {
        if (!spec?.acp) throw new HttpError(400, 'ACP_UNSUPPORTED', `${opts.agentId} 未声明 ACP 模式，请使用 CLI 模式`);
        if (spec.acp.mode === 'native') {
          const exe = this.takeover.resolveExecutable(opts.agentId);
          if (!exe) { rec.status = 'error'; rec.stderr = `未在 PATH 找到可执行文件 ${spec.executables.join(' / ')}，可点击安装或切换 CLI 模式`; rec.finishedAt = nowIso(); throw new HttpError(404, 'AGENT_NOT_INSTALLED', rec.stderr); }
          command = exe;
          args = spec.acp.args || [];
        } else {
          const adapterSpec = AGENT_CATALOG.find((a) => a.id === opts.agentId)!;
          void adapterSpec;
          // 优先本地 codex-acp / claude-agent-acp，否则 npx -y
          const localAdapter = findAdapterBin(spec.acp.executable || '');
          if (localAdapter) { command = localAdapter; args = spec.acp.args || []; }
          else { command = process.platform === 'win32' ? 'npx.cmd' : 'npx'; args = ['-y', spec.acp.npxPackage!, ...(spec.acp.args || [])]; }
        }
      }
      rec.command = command; rec.args = args.map((a) => (a === opts.prompt ? '<prompt>' : a));
      writeLog(`$ ${command} ${rec.args.join(' ')}\n`);
      // ACP 异步跑，立即返回 run 记录供轮询
      void runAcpSession({ command, args, cwd, env, prompt: opts.prompt, timeoutMs: opts.timeoutMs, permissionMode: opts.permissionMode, onUpdate: (t) => { rec.output = t; } })
        .then((r) => {
          if (rec.status !== 'stopped') rec.status = 'done';
          if (!rec.output) rec.output = r.text || `（结束：${r.stopReason}，无文本输出）`;
          rec.exitCode = 0;
          rec.finishedAt = nowIso();
          writeLog(rec.output + `\n\n[stopReason=${r.stopReason}]`);
        })
        .catch((e: Error) => {
          if (rec.status === 'running') rec.status = 'error';
          rec.stderr += e.message;
          rec.finishedAt = nowIso();
          writeLog(`\n[ERROR] ${e.message}`);
        });
      return this.get(id)!;
    }

    // CLI 模式
    const commandStr = opts.command || this.takeover.resolveExecutable(opts.agentId) || '';
    if (!commandStr) {
      rec.status = 'error';
      rec.stderr = `未在 PATH 中找到 ${spec?.executables.join(' / ') || opts.agentId}，请先在智能体页安装或填写自定义可执行文件路径`;
      rec.finishedAt = nowIso();
      throw new HttpError(404, 'AGENT_NOT_INSTALLED', rec.stderr);
    }
    const command = commandStr;
    const args = (opts.args ?? spec?.headlessArgs ?? ['{prompt}']).map((a) => a.replaceAll('{prompt}', opts.prompt).replaceAll('{model}', session.model));
    rec.command = command;
    rec.args = args.map((a) => (a === opts.prompt ? '<prompt>' : a));

    const child: ChildProcess = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', shell: process.platform === 'win32' });
    rec.proc = child;
    let settled = false;
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const timer = setTimeout(() => {
      if (rec.status === 'running') this.stop(id);
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => { rec.output = (rec.output + d.toString('utf8')).slice(-1024 * 1024); writeLog(d.toString('utf8')); });
    child.stderr?.on('data', (d: Buffer) => { rec.stderr = (rec.stderr + d.toString('utf8')).slice(-200 * 1024); writeLog('[stderr] ' + d.toString('utf8')); });
    child.on('error', (e) => {
      if (settled) return; settled = true; clearTimeout(timer);
      rec.status = 'error'; rec.stderr += e.message; rec.finishedAt = nowIso();
    });
    child.on('close', (code) => {
      if (settled) return; settled = true; clearTimeout(timer);
      rec.exitCode = code;
      if (rec.status === 'running') rec.status = code === 0 ? 'done' : 'error';
      if (!rec.output.trim() && rec.stderr.trim()) rec.output = rec.stderr;
      rec.finishedAt = nowIso();
      writeLog(`\n[exit=${code}]`);
    });

    // 若参数模板没有 {prompt} 占位符，且非内置 dsh 样式（通过 stdin 传入），追加到参数末尾
    const templateHasPrompt = (opts.args ?? spec?.headlessArgs ?? []).some((a) => a.includes('{prompt}'));
    if (!templateHasPrompt) {
      if (opts.agentId === 'deepseek-harness' && !opts.args) {
        child.stdin?.end(opts.prompt);
      } else {
        // 对未声明占位的模板补一个提示词参数，避免智能体空跑
        child.stdin?.end(opts.prompt);
      }
    } else {
      child.stdin?.end();
    }

    // 返回实时记录快照
    return { ...this.get(id)! };
  }
}

function findAdapterBin(name: string): string | undefined {
  if (!name) return undefined;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const suffix of process.platform === 'win32' ? ['', '.cmd', '.exe'] : ['']) {
      const full = path.join(d, name + suffix);
      if (fs.existsSync(full)) return full;
    }
  }
  return undefined;
}
