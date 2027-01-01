// NexusControl 插件沙箱子进程：vm 隔离执行插件代码，仅暴露受控 ctx（网络按授权主机白名单）
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

let req;
try {
  req = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch (e) {
  out({ ok: false, error: '插件宿主收到非法输入' });
  process.exit(0);
}

const logs = [];
const pushLog = (...args) => {
  if (logs.length < 100) logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 500));
};

let realFetch;
if (req.allowNet && typeof fetch === 'function') {
  const allowed = Array.isArray(req.allowedHosts) && req.allowedHosts.length ? req.allowedHosts : ['*'];
  realFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('仅支持 http/https');
    const host = u.hostname.toLowerCase();
    const ok = allowed.some((h) => h === '*' || host === h || host.endsWith(`.${h.replace(/^\*\./, '')}`));
    if (!ok) throw new Error(`网络目标 ${host} 未在 allowedHosts 中授权`);
    const res = await fetch(u, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    return { status: res.status, ok: res.ok, text: () => res.text(), json: () => res.json() };
  };
}

const sandbox = {
  module: { exports: {} },
  exports: {},
  console: { log: pushLog, info: pushLog, warn: pushLog, error: pushLog },
  setTimeout: undefined,
  setInterval: undefined,
  TextEncoder,
  TextDecoder,
  URL,
  URLSearchParams,
  Buffer,
  atob: (s) => Buffer.from(s, 'base64').toString('utf8'),
  btoa: (s) => Buffer.from(s, 'utf8').toString('base64'),
  fetch: realFetch,
};
sandbox.exports = sandbox.module.exports;

const ctx = {
  fetch: realFetch,
  log: pushLog,
  input: req.input,
};

function finish(payload) {
  out({ ...payload, logs });
  process.exit(0);
}

(async () => {
  try {
    const entry = req.entry || 'index.js';
    const entryPath = path.join(req.dir, entry);
    if (!entryPath.startsWith(path.resolve(req.dir))) throw new Error('插件入口越界');
    const code = fs.readFileSync(entryPath, 'utf8');
    vm.createContext(sandbox);
    new vm.Script(code, { filename: entry }).runInContext(sandbox, { timeout: 2000 });
    let exp = sandbox.module.exports;
    if (exp && exp.default && !exp.tools && !exp.handler) exp = exp.default;
    let fn;
    if (typeof exp === 'function') fn = exp;
    else if (exp && typeof exp === 'object') {
      if (exp.tools && typeof exp.tools === 'object') {
        fn = exp.tools[req.tool || 'default'] || exp.tools[Object.keys(exp.tools)[0]];
      }
      if (!fn && typeof exp.handler === 'function') fn = exp.handler;
    }
    if (typeof fn !== 'function') throw new Error(`插件未导出可调用工具 ${req.tool || ''}`.trim());
    const result = await Promise.race([
      Promise.resolve(fn(req.input ?? {}, ctx)),
      new Promise((_, rej) => setTimeout(() => rej(new Error('插件执行超时（10s）')), 10_000)),
    ]);
    finish({ ok: true, result: result === undefined ? null : result });
  } catch (e) {
    finish({ ok: false, error: e && e.message ? e.message : String(e) });
  }
})();
