import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

export interface DaemonInfo {
  running: boolean;
  pid: number | null;
  pidFile: string;
  logFile: string;
  url?: string;
  logBytes: number;
  logUpdatedAt?: string;
}

export function daemonPaths(dataDir: string, kind: 'server' | 'client' = 'server'): { pidFile: string; logFile: string } {
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    pidFile: path.join(dataDir, kind === 'server' ? 'nexus-server.pid' : 'nexus-client.pid'),
    logFile: path.join(dataDir, kind === 'server' ? 'nexus-server.log' : 'nexus-client.log'),
  };
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // 容器内 PID 1 未及时回收子进程时可能出现僵尸态，僵尸视为已退出
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close > 0 && stat.slice(close + 2).startsWith('Z')) return false;
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readLivePid(pidFile: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (isAlive(pid)) return pid;
    try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
    return null;
  } catch {
    return null;
  }
}

export function tailLines(file: string, count = 80): string {
  try {
    if (!fs.existsSync(file)) return '';
    const size = fs.statSync(file).size;
    const readBytes = Math.min(size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, size - readBytes);
      const text = buf.toString('utf8');
      return text.split('\n').slice(-count).join('\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function daemonStatus(dataDir: string, kind: 'server' | 'client' = 'server'): DaemonInfo {
  const { pidFile, logFile } = daemonPaths(dataDir, kind);
  const pid = readLivePid(pidFile);
  let logBytes = 0;
  let logUpdatedAt: string | undefined;
  try {
    const st = fs.statSync(logFile);
    logBytes = st.size;
    logUpdatedAt = st.mtime.toISOString();
  } catch { /* not created yet */ }
  return { running: Boolean(pid), pid, pidFile, logFile, logBytes, logUpdatedAt };
}

function loopbackHost(bind: string): string {
  if (!bind || bind === '0.0.0.0' || bind === '::' || bind === '::0') return '127.0.0.1';
  return bind;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startDaemon(opts: {
  dataDir: string;
  kind?: 'server' | 'client';
  bind: string;
  port: number;
  extraArgs?: string[];
  timeoutMs?: number;
}): Promise<{ ok: true; pid: number; url: string; logFile: string; alreadyRunning?: boolean }> {
  const kind = opts.kind ?? 'server';
  const { pidFile, logFile } = daemonPaths(opts.dataDir, kind);
  const existing = readLivePid(pidFile);
  const host = loopbackHost(opts.bind);
  const url = kind === 'client' ? `http://${host}:${opts.port}` : `http://${host}:${opts.port}`;
  const healthPath = kind === 'client' ? '/' : '/healthz';

  if (existing) {
    return { ok: true, pid: existing, url, logFile, alreadyRunning: true };
  }

  // 父进程 execArgv 保留 --import tsx 等运行时参数；清理 --enable-source-maps 之外的危险参数
  const execArgv = process.execArgv.filter((a) => a !== '--inspect' && !a.startsWith('--inspect='));
  const childArgs = [...execArgv, process.argv[1], ...forwardedArgs(opts.extraArgs ?? []), '--foreground'];
  fs.writeSync(fs.openSync(logFile, 'a'), ''); // 确保文件存在
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    fs.writeSync(logFd, `\n[NexusControl] 后台守护启动 ${new Date().toISOString()} · ${process.execPath} ${childArgs.join(' ')}\n`);
  } catch { /* ignore */ }

  const child = spawn(process.execPath, childArgs, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXUS_DATA_DIR: opts.dataDir,
      NEXUS_DAEMON_CHILD: '1',
      NEXUS_FOREGROUND: '1',
    },
    detached: process.platform !== 'win32',
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  fs.closeSync(logFd);
  child.unref();

  if (child.pid) fs.writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
  let exited: number | null = null;
  child.once('exit', (code) => { exited = code ?? -1; });

  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    if (exited !== null) {
      try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
      throw new Error(`后台进程提前退出（code=${exited}）。最近日志：\n${tailLines(logFile, 25)}`);
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}${healthPath}`, { signal: AbortSignal.timeout(1000) });
      if (res.ok || (kind === 'client' && res.status < 500)) {
        return { ok: true, pid: child.pid!, url, logFile };
      }
    } catch { /* still booting */ }
    await sleep(200);
  }
  try { process.kill(child.pid!, 'SIGKILL'); } catch { /* ignore */ }
  try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  throw new Error(`等待后台服务就绪超时（${url}）。最近日志：\n${tailLines(logFile, 25)}`);
}

/** 只转发服务端识别的参数，避免把 start 子命令重复传给子进程 */
function forwardedArgs(extraArgs: string[]): string[] {
  const out: string[] = [];
  const valueFlags = new Set(['--port', '--bind', '--server']);
  const allowedFlags = new Set(['--tunnel', '--client']);
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i];
    if (valueFlags.has(a) && extraArgs[i + 1]) {
      out.push(a, extraArgs[i + 1]);
      i++;
    } else if (a.startsWith('--port=') || a.startsWith('--bind=') || a.startsWith('--server=')) {
      out.push(a);
    } else if (allowedFlags.has(a)) {
      out.push(a);
    }
  }
  return out;
}

export async function stopDaemon(dataDir: string, kind: 'server' | 'client' = 'server'): Promise<{ stopped: boolean; pid: number | null; message: string }> {
  const { pidFile } = daemonPaths(dataDir, kind);
  const pid = readLivePid(pidFile);
  if (!pid) return { stopped: false, pid: null, message: '没有正在运行的后台进程' };

  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && isAlive(pid)) {
    await sleep(150);
  }
  if (isAlive(pid) && process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
  try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  return { stopped: true, pid, message: `已停止后台进程 (PID ${pid})` };
}
