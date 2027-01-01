// NexusControl Octopus 插件兼容桥接宿主（Jaunt 桥）
// 在独立子进程中使用 node:vm SourceTextModule 加载官方 octopus-sdk.js 与插件 ESM 入口，
// 通过 __oct_post / __oct_sync / __oct_log / __oct_now / __oct_register 与宿主桥交互。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

let hostDispatch = null;
let nextRpcId = 1;
const pendingInvokes = new Map();
const bridgeTimers = new Map();
const toolsMeta = new Map();
const commandsSet = new Set();
const exportsSet = new Set();
const logs = [];
let context = null;
let pluginNamespace = null;
let bridgeConfig = null;

const safeLog = (level, ...args) => {
  const line = args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ').slice(0, 1000);
  if (logs.length < 200) logs.push(`[${level}] ${line}`);
  try { process.stderr.write(`[octo-plugin] ${line}\n`); } catch { /* ignore */ }
};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function readJsonFile(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
function writeJsonFile(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(value ?? null, null, 2), { mode: 0o600 });
}

function manifestPermissions() {
  const p = bridgeConfig?.manifest?.permissions;
  if (Array.isArray(p)) return p.map(String);
  if (p && typeof p === 'object') return Object.keys(p);
  return [];
}

function hasPermission(permission) {
  const perm = String(permission || '');
  if (!perm) return false;
  const always = ['storage', 'mcp.tools', 'notifications', 'commands', 'events', 'ui', 'config', 'net', 'net.fetch', 'scheduler', 'l10n'];
  if (always.includes(perm)) return true;
  const raw = bridgeConfig?.manifest?.permissions;
  if (Array.isArray(raw)) return raw.includes(perm) || raw.some((x) => String(x).startsWith(perm.split('.')[0] + '.'));
  if (raw && typeof raw === 'object') {
    if (perm in raw) return true;
    const top = perm.split('.')[0];
    const val = raw[top];
    if (val === undefined || val === false || val === null) return false;
    if (perm.includes('.')) {
      const sub = perm.slice(top.length + 1);
      if (Array.isArray(val)) return val.includes(sub) || val.includes('*');
      if (typeof val === 'object') return sub in val || Object.keys(val).some((k) => sub.startsWith(k));
    }
    return true;
  }
  return false;
}

function configDefault(key) {
  const props = bridgeConfig?.manifest?.contributes?.configuration?.properties;
  if (props && props[key] && 'default' in props[key]) return props[key].default;
  return undefined;
}

function allowedNetHost(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) return false;
    const raw = bridgeConfig?.manifest?.permissions;
    const hosts = Array.isArray(raw) ? raw.filter((h) => !['mcp.tools', 'notifications'].includes(h) && h.includes('.')) : (raw?.net?.hosts || raw?.network || []);
    if (Array.isArray(hosts) && hosts.length > 0 && !hosts.includes('*')) {
      const h = u.hostname.toLowerCase();
      return hosts.some((x) => { const hx = String(x).toLowerCase().replace(/^\*\./, ''); return h === hx || h.endsWith('.' + hx); });
    }
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') {
      return !Array.isArray(hosts) || hosts.length === 0 || hosts.some((x) => String(x).includes('localhost') || String(x) === '*');
    }
    return true;
  } catch { return false; }
}

function pathAllowed(p, write = false) {
  try {
    const real = path.resolve(String(p || ''));
    const roots = write
      ? [bridgeConfig.dataPath]
      : [bridgeConfig.dir, bridgeConfig.dataPath, ...(bridgeConfig.workspaceRoots || [])];
    return roots.some((r) => {
      const rr = path.resolve(r);
      return real === rr || real.startsWith(rr + path.sep);
    });
  } catch { return false; }
}

async function handleRequest(method, args, text) {
  const dp = bridgeConfig.dataPath;
  switch (method) {
    case 'storage.get': {
      const store = readJsonFile(path.join(dp, 'storage.json'), {});
      const ns = args.scope === 'project' ? `project:${args.projectId || 'default'}` : 'global';
      return store[ns] ? store[ns][args.key] : undefined;
    }
    case 'storage.set': {
      const p = path.join(dp, 'storage.json');
      const store = readJsonFile(p, {});
      const ns = args.scope === 'project' ? `project:${args.projectId || 'default'}` : 'global';
      if (!store[ns]) store[ns] = {};
      store[ns][args.key] = args.value ?? null;
      writeJsonFile(p, store);
      return true;
    }
    case 'storage.delete': {
      const p = path.join(dp, 'storage.json');
      const store = readJsonFile(p, {});
      const ns = args.scope === 'project' ? `project:${args.projectId || 'default'}` : 'global';
      if (store[ns]) delete store[ns][args.key];
      writeJsonFile(p, store);
      return true;
    }
    case 'storage.keys': {
      const store = readJsonFile(path.join(dp, 'storage.json'), {});
      const ns = args.scope === 'project' ? `project:${args.projectId || 'default'}` : 'global';
      return Object.keys(store[ns] || {});
    }
    case 'config.set': {
      const p = path.join(dp, 'config.json');
      const cfg = readJsonFile(p, {});
      cfg[args.key] = args.value;
      writeJsonFile(p, cfg);
      return true;
    }
    case 'permissions.request':
      return true;
    case 'commands.execute': {
      const cmdArgs = Array.isArray(args.args) ? args.args : [];
      return invokeInPlugin(`command:${args.id}`, cmdArgs, '');
    }
    case 'commands.list':
      return [...commandsSet];
    case 'projects.all':
      return [{ id: 'nexus-workspace', name: 'NexusControl Workspace', path: bridgeConfig.workspaceRoots?.[0] || bridgeConfig.dataPath }];
    case 'projects.items':
    case 'projects.groups':
    case 'devices.list':
    case 'bots.list':
    case 'mcp.servers.list':
    case 'plugins.list':
    case 'fs.findFiles':
    case 'fs.searchNames':
      return [];
    case 'process.run': {
      const cmd = String(args.command || args.binary || '');
      const allowed = bridgeConfig.allowedCommands || [];
      const baseCmd = path.basename(cmd);
      if (!cmd || (!allowed.includes(cmd) && !allowed.includes(baseCmd))) {
        return { exitCode: -1, code: -1, stdout: '', stderr: `命令 ${cmd} 未在插件声明的 process.run 允许列表中`, timedOut: false, elapsedMs: 0 };
      }
      const cwd = args.cwd && pathAllowed(args.cwd) ? args.cwd : dp;
      const timeoutMs = Math.min(60_000, Number(args.timeoutMs) || 15_000);
      return await new Promise((resolve) => {
        const started = Date.now();
        let stdout = '', stderr = '', timedOut = false;
        const child = spawn(cmd, (args.args || []).map(String), { cwd, env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: dp, ...args.env }, shell: false });
        const t = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
        child.stdout?.on('data', (d) => { if (stdout.length < 2 * 1024 * 1024) stdout += d.toString('utf8'); });
        child.stderr?.on('data', (d) => { if (stderr.length < 1024 * 1024) stderr += d.toString('utf8'); });
        child.on('error', (e) => { stderr += e.message; });
        child.on('close', (code) => {
          clearTimeout(t);
          resolve({ exitCode: code ?? -1, code: code ?? -1, stdout, stderr, timedOut, elapsedMs: Date.now() - started });
        });
        if (text) child.stdin?.end(text); else child.stdin?.end();
      });
    }
    case 'net.fetch': {
      const url = String(args.url || '');
      if (!allowedNetHost(url)) throw new Error(`目标地址 ${url} 不在插件允许的网络白名单内`);
      const body = args.bodyIsBase64 ? Buffer.from(text || '', 'base64') : (text || undefined);
      const res = await fetch(url, {
        method: args.method || 'GET',
        headers: args.headers || {},
        body: ['GET', 'HEAD'].includes((args.method || 'GET').toUpperCase()) ? undefined : body,
        signal: AbortSignal.timeout(Math.min(30_000, Number(args.timeoutMs) || 15_000)),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: buf.toString('base64') };
    }
    case 'crypto.sha256':
    case 'crypto.sha1':
    case 'crypto.hmacSha256': {
      const algo = method === 'crypto.sha256' ? 'sha256' : method === 'crypto.sha1' ? 'sha1' : 'sha256';
      const key = Buffer.from(args.key?.base64 || (typeof args.key === 'string' ? args.key : ''), 'base64');
      const data = Buffer.from(text || (args.data ? Buffer.from(args.data, 'base64').toString('binary') : ''), 'binary');
      const h = method === 'crypto.hmacSha256' ? crypto.createHmac(algo, key) : crypto.createHash(algo);
      const digest = h.update(data).digest();
      return { base64: digest.toString('base64'), hex: digest.toString('hex'), bytes: digest.toString('base64') };
    }
    case 'fs.exists':
      return pathAllowed(args.path) && fs.existsSync(args.path);
    case 'fs.isBinary': {
      if (!pathAllowed(args.path) || !fs.existsSync(args.path)) return false;
      return fs.readFileSync(args.path).subarray(0, 8000).includes(0);
    }
    case 'fs.readText':
      if (!pathAllowed(args.path)) throw new Error('路径超出插件可读目录范围');
      return fs.readFileSync(args.path, 'utf8');
    case 'fs.readBytes': {
      if (!pathAllowed(args.path)) throw new Error('路径超出插件可读目录范围');
      const buf = fs.readFileSync(args.path);
      const off = Number(args.offset) || 0;
      const len = args.length ? Number(args.length) : buf.length - off;
      return buf.subarray(off, off + len).toString('base64');
    }
    case 'fs.stat': {
      if (!pathAllowed(args.path) || !fs.existsSync(args.path)) return null;
      const st = fs.statSync(args.path);
      return { path: args.path, size: st.size, isFile: st.isFile(), isDirectory: st.isDirectory(), mtimeMs: st.mtimeMs, modifiedAt: st.mtimeMs, isSymbolicLink: st.isSymbolicLink() };
    }
    case 'fs.list': {
      if (!pathAllowed(args.directory) || !fs.existsSync(args.directory)) return [];
      return fs.readdirSync(args.directory).map((name) => ({ name, isDirectory: fs.statSync(path.join(args.directory, name)).isDirectory() }));
    }
    case 'fs.writeText':
      if (!pathAllowed(args.path, true)) throw new Error('插件写文件仅限自身数据目录');
      fs.mkdirSync(path.dirname(path.resolve(args.path)), { recursive: true });
      fs.writeFileSync(path.resolve(args.path), String(text ?? ''), 'utf8');
      return true;
    case 'fs.createDirectory':
      if (!pathAllowed(args.path, true)) throw new Error('插件创建目录仅限自身数据目录');
      fs.mkdirSync(path.resolve(args.path), { recursive: true });
      return true;
    case 'notifications.show':
      safeLog('notify', `${args.title || ''}: ${args.body || ''}`);
      return args.id || `ntf-${Date.now()}`;
    case 'shell.open':
    case 'shell.reveal':
      return false;
    default:
      if (method.endsWith('.list') || method.endsWith('.all') || method.endsWith('.keys')) return [];
      return null;
  }
}

function handleSync(method, args) {
  switch (method) {
    case 'env':
      return { appVersion: '0.4.0', apiVersion: 0, engineVersion: '2.7.0', platform: process.platform, language: 'zh-CN', isDev: false, capabilities: ['mcp', 'storage', 'net', 'crypto'] };
    case 'l10n.bundle': {
      const locale = bridgeConfig.manifest?.l10n || {};
      return locale['zh-CN'] || {};
    }
    case 'permissions.has':
      return hasPermission(args.permission);
    case 'config.get': {
      const cfg = readJsonFile(path.join(bridgeConfig.dataPath, 'config.json'), {});
      return args.key in cfg ? cfg[args.key] : configDefault(args.key);
    }
    case 'projects.current':
      return { id: 'nexus-workspace', name: 'NexusControl Workspace', path: bridgeConfig.workspaceRoots?.[0] || bridgeConfig.dataPath };
    case 'workspace.activeItem':
      return undefined;
    case 'app.state':
      return { focused: true, visible: true, idleSeconds: 0 };
    case 'devices.current':
      return { key: 'local', kind: 'local', name: 'NexusControl Server', status: 'local', capabilities: ['pluginTools'], supportsPluginTools: true };
    case 'fs.scopes':
      return [];
    case 'context.get':
      return undefined;
    default:
      return undefined;
  }
}

function invokeInPlugin(handlerName, argsArray, textArg) {
  if (typeof hostDispatch !== 'function') return Promise.reject(new Error('插件桥尚未初始化'));
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingInvokes.delete(id);
      reject(new Error('插件工具调用超时（20s）'));
    }, 20_000);
    timer.unref?.();
    pendingInvokes.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      hostDispatch('invoke', id, handlerName, JSON.stringify(argsArray), textArg || '', undefined);
    } catch (e) {
      clearTimeout(timer);
      pendingInvokes.delete(id);
      reject(e);
    }
  });
}

function setupBridgeContext(sdkPath) {
  const sandbox = {
    console: { log: (...a) => safeLog('info', ...a), warn: (...a) => safeLog('warn', ...a), error: (...a) => safeLog('error', ...a), info: (...a) => safeLog('info', ...a) },
    URL,
    URLSearchParams,
    fetch: undefined, // 插件须通过 octopus.net.fetch 走宿主白名单
    TextEncoder,
    TextDecoder,
    queueMicrotask: (fn) => Promise.resolve().then(fn).catch((e) => safeLog('error', String(e))),
    __oct_log: (level, msg) => safeLog(level, msg),
    __oct_now: () => Date.now(),
    __oct_register: (d) => { hostDispatch = d; },
    __oct_sync: (method, jsonArgs) => {
      let out;
      try { out = handleSync(String(method), jsonArgs ? JSON.parse(jsonArgs) : {}); } catch { out = undefined; }
      return out === undefined ? '' : JSON.stringify(out);
    },
    __oct_post: (kind, id, method, jsonArgs, text) => {
      if (kind === 'result' || kind === 'error') {
        const p = pendingInvokes.get(Number(id));
        if (p) {
          pendingInvokes.delete(Number(id));
          if (kind === 'result') p.resolve(jsonArgs ? JSON.parse(jsonArgs) : (text || undefined));
          else { let errObj = {}; try { errObj = jsonArgs ? JSON.parse(jsonArgs) : {}; } catch { errObj = { message: String(jsonArgs) }; } p.reject(new Error(errObj.message || '插件内部错误')); }
        }
        return;
      }
      if (kind === 'notify') {
        try {
          const args = jsonArgs ? JSON.parse(jsonArgs) : {};
          if (method === 'timer.set') {
            const cb = () => { try { hostDispatch?.('timer', Number(args.id), '', '', '', undefined); } catch (e) { safeLog('error', String(e)); } };
            const handle = args.repeat ? setInterval(cb, Math.max(20, Number(args.ms) || 1000)) : setTimeout(cb, Math.max(20, Number(args.ms) || 1000));
            if (typeof handle.unref === 'function') handle.unref();
            bridgeTimers.set(Number(args.id), handle);
          } else if (method === 'timer.clear') {
            const h = bridgeTimers.get(Number(args.id));
            if (h) { clearTimeout(h); clearInterval(h); bridgeTimers.delete(Number(args.id)); }
          } else if (method === 'mcp.tool.meta') {
            toolsMeta.set(String(args.id), { id: String(args.id), kind: 'mcp', name: args.name || String(args.id), description: args.description || '', inputSchema: args.inputSchema || { type: 'object', properties: {} }, target: `mcp.tool:${args.id}` });
          } else if (method === 'mcp.tool.remove') {
            toolsMeta.delete(String(args.id));
          } else if (method === 'commands.register') {
            commandsSet.add(String(args.id));
          } else if (method === 'commands.unregister') {
            commandsSet.delete(String(args.id));
          } else if (method === 'plugins.exports.publish') {
            for (const m of args.methods || []) exportsSet.add(String(m));
          } else if (method === 'ui.toast') {
            safeLog('toast', args.title || args.message || '');
          }
        } catch (e) { safeLog('error', 'notify error', String(e)); }
        return;
      }
      if (kind === 'request') {
        let args = {};
        try { args = jsonArgs ? JSON.parse(jsonArgs) : {}; } catch { /* ignore */ }
        handleRequest(String(method), args, text || '')
          .then((r) => {
            const hasJson = r !== undefined;
            hostDispatch?.('resolve', Number(id), '', hasJson ? JSON.stringify(r) : '', hasJson ? '' : '', undefined);
          })
          .catch((e) => {
            hostDispatch?.('reject', Number(id), '', JSON.stringify({ code: 'HostError', message: e?.message || String(e) }), '', undefined);
          });
      }
    },
  };

  const ctx = vm.createContext(sandbox, { name: 'octopus-plugin' });
  // 在 VM 内注入 base64 polyfill（VM 自有 Uint8Array intrinsic）与全局 URL
  new vm.Script(`
    if (typeof Uint8Array.fromBase64 !== 'function') {
      Uint8Array.fromBase64 = (s) => {
        const bin = atob ? null : null;
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        let clean = String(s).replace(/\\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        while (clean.length % 4) clean += '=';
        const out = [];
        for (let i = 0; i < clean.length; i += 4) {
          const a = chars.indexOf(clean[i]), b = chars.indexOf(clean[i+1]), c = chars.indexOf(clean[i+2]), d = chars.indexOf(clean[i+3]);
          out.push(((a << 2) | (b >> 4)) & 255);
          if (clean[i+2] !== '=') out.push(((b << 4) | (c >> 2)) & 255);
          if (clean[i+3] !== '=') out.push(((c << 6) | d) & 255);
        }
        return new Uint8Array(out);
      };
    }
    if (typeof Uint8Array.prototype.toBase64 !== 'function') {
      Uint8Array.prototype.toBase64 = function() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        let out = '';
        for (let i = 0; i < this.length; i += 3) {
          const a = this[i], b = i+1 < this.length ? this[i+1] : 0, c = i+2 < this.length ? this[i+2] : 0;
          out += chars[a >> 2] + chars[((a & 3) << 4) | (b >> 4)] + (i+1 < this.length ? chars[((b & 15) << 2) | (c >> 6)] : '=') + (i+2 < this.length ? chars[c & 63] : '=');
        }
        return out;
      };
    }
  `).runInContext(ctx);

  return ctx;
}

async function loadEsmModule(entryPath, ctx, cache = new Map()) {
  const real = fs.realpathSync(entryPath);
  if (cache.has(real)) return cache.get(real);
  const code = fs.readFileSync(real, 'utf8');
  const mod = new vm.SourceTextModule(code, { context: ctx, identifier: real });
  cache.set(real, mod);
  await mod.link(async (specifier, referencing) => {
    if (specifier === 'octopus') {
      const sdkPath = bridgeConfig.sdkPath;
      if (!cache.has(sdkPath)) {
        const sdkCode = fs.readFileSync(sdkPath, 'utf8');
        const sdkMod = new vm.SourceTextModule(sdkCode, { context: ctx, identifier: sdkPath });
        cache.set(sdkPath, sdkMod);
        await sdkMod.link(() => { throw new Error('octopus SDK 不应有外部 import'); });
        await sdkMod.evaluate();
      }
      return cache.get(sdkPath);
    }
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const baseDir = path.dirname(referencing.identifier);
      let target = path.resolve(baseDir, specifier);
      if (!fs.existsSync(target) && !target.endsWith('.js')) target += '.js';
      const resolved = fs.realpathSync(target);
      if (!resolved.startsWith(bridgeConfig.dir + path.sep) && resolved !== bridgeConfig.dir) throw new Error(`禁止加载插件目录外的模块：${specifier}`);
      return loadEsmModule(resolved, ctx, cache);
    }
    // 兼容部分插件引用的 node: 内置纯计算模块（如 node:crypto / node:path 不提供，抛出清晰错误）
    throw new Error(`插件模块 "${specifier}" 不受沙箱支持，请使用 octopus SDK API`);
  });
  return mod;
}

async function initPlugin(msg) {
  bridgeConfig = { ...msg };
  fs.mkdirSync(bridgeConfig.dataPath, { recursive: true });
  fs.mkdirSync(path.join(bridgeConfig.dataPath, 'tmp'), { recursive: true });
  context = setupBridgeContext(msg.sdkPath);
  bridgeConfig.sdkPath = fs.realpathSync(msg.sdkPath);
  const cache = new Map();
  await loadEsmModule(bridgeConfig.sdkPath, context, cache);
  const entryPath = path.resolve(bridgeConfig.dir, bridgeConfig.entry || 'main.js');
  if (!entryPath.startsWith(bridgeConfig.dir)) throw new Error('插件入口越界');
  const mod = await loadEsmModule(entryPath, context, cache);
  await mod.evaluate();
  pluginNamespace = mod.namespace;

  const activate = typeof pluginNamespace.activate === 'function'
    ? pluginNamespace.activate
    : (typeof pluginNamespace.default?.activate === 'function' ? pluginNamespace.default.activate.bind(pluginNamespace.default) : undefined);

  if (activate && typeof hostDispatch === 'function') {
    const id = nextRpcId++;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pendingInvokes.delete(id); resolve({ warning: 'activate timeout' }); }, 15_000);
      timer.unref?.();
      pendingInvokes.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
    hostDispatch('lifecycle', id, 'activate', JSON.stringify({
      id: bridgeConfig.manifest.id,
      version: bridgeConfig.manifest.version,
      pluginPath: bridgeConfig.dir,
      dataPath: bridgeConfig.dataPath,
      tmpPath: path.join(bridgeConfig.dataPath, 'tmp'),
    }), '', activate);
    await done.catch((e) => safeLog('warn', 'activate rejected:', e.message));
  }

  // 合并 manifest 中声明但未显式 register 的工具/命令（便于用户发现能力）
  const declaredMcp = bridgeConfig.manifest.contributes?.mcpTools || [];
  for (const t of declaredMcp) {
    const tid = String(t.id || t);
    if (!toolsMeta.has(tid)) toolsMeta.set(tid, { id: tid, kind: 'mcp', name: t.title || t.name || tid, description: t.description || '', inputSchema: t.inputSchema || { type: 'object' }, target: `mcp.tool:${tid}`, declaredOnly: true });
  }
  const declaredCmds = bridgeConfig.manifest.contributes?.commands || [];
  for (const c of declaredCmds) commandsSet.add(String(c.id || c));

  return {
    tools: [...toolsMeta.values()],
    commands: [...commandsSet].map((c) => ({ id: c, kind: 'command', name: c })),
    exports: [...exportsSet],
    logs: logs.slice(-20),
  };
}

let inBuf = '';
process.stdin.on('data', (chunk) => {
  inBuf += chunk.toString('utf8');
  let nl;
  while ((nl = inBuf.indexOf('\n')) >= 0) {
    const line = inBuf.slice(0, nl);
    inBuf = inBuf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    void handleMessage(msg);
  }
});

async function handleMessage(msg) {
  if (msg.type === 'init') {
    try {
      const info = await initPlugin(msg);
      send({ type: 'ready', id: msg.id, ok: true, ...info });
    } catch (e) {
      send({ type: 'ready', id: msg.id, ok: false, error: e?.stack || e?.message || String(e) });
    }
    return;
  }
  if (msg.type === 'invoke') {
    try {
      let result;
      if (msg.kind === 'command') {
        result = await invokeInPlugin(`command:${msg.name}`, Array.isArray(msg.args) ? msg.args : (msg.args !== undefined ? [msg.args] : []), msg.text || '');
      } else if (msg.kind === 'export') {
        result = await invokeInPlugin('plugins.export.call', [msg.name, Array.isArray(msg.args) ? msg.args : [msg.args]], '');
      } else {
        const target = String(msg.name).startsWith('mcp.tool:') ? msg.name : `mcp.tool:${msg.name}`;
        result = await invokeInPlugin(target, [msg.args ?? {}, {}], '');
      }
      send({ type: 'result', id: msg.id, ok: true, result: result === undefined ? null : result });
    } catch (e) {
      send({ type: 'result', id: msg.id, ok: false, error: e?.message || String(e) });
    }
    return;
  }
  if (msg.type === 'ping') {
    send({ type: 'pong', id: msg.id });
    return;
  }
  if (msg.type === 'shutdown') {
    try {
      const deactivate = pluginNamespace?.deactivate;
      if (typeof deactivate === 'function') {
        const id = nextRpcId++;
        pendingInvokes.set(id, { resolve: () => {}, reject: () => {} });
        hostDispatch?.('lifecycle', id, 'deactivate', '{}', '', deactivate);
      }
    } catch { /* ignore */ }
    for (const h of bridgeTimers.values()) { clearTimeout(h); clearInterval(h); }
    process.exit(0);
  }
}
