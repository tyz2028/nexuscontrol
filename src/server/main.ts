import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createApp } from './app.js';
import { createClientProxy } from './client.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { startDaemon, stopDaemon, daemonStatus, tailLines } from './daemon.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const VALUE_FLAGS = new Set(['--port', '--bind', '--server', '--lines', '-n']);
const positionals: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--') && a.includes('=')) continue;
  if (VALUE_FLAGS.has(a)) { i++; continue; }
  if (a.startsWith('-')) continue;
  positionals.push(a);
}
const command = positionals[0];
function flagValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
}

function version(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function runDoctor(): Promise<number> {
  const cfg = loadConfig(process.env);
  const results: { name: string; ok: boolean | 'warn'; detail: string }[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  results.push({ name: 'Node.js 版本', ok: major >= 22, detail: `${process.version}（要求 >= 22）` });

  let dataWritable = false;
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const probe = path.join(cfg.dataDir, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    dataWritable = true;
  } catch (err) {
    results.push({ name: '数据目录可写', ok: false, detail: `${cfg.dataDir}: ${(err as Error).message}` });
  }
  if (dataWritable) results.push({ name: '数据目录可写', ok: true, detail: cfg.dataDir });

  let dbOk = false;
  let dbDetail = '';
  try {
    const db = new Db(cfg.dataDir);
    const integrity = String(db.raw.pragma('integrity_check', { simple: true }));
    const wal = String(db.raw.pragma('journal_mode', { simple: true }));
    dbOk = integrity === 'ok';
    dbDetail = `integrity=${integrity}, journal_mode=${wal}, schema=${(db.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value ?? '未知'}`;
    await db.close();
  } catch (err) {
    dbDetail = (err as Error).message;
  }
  results.push({ name: 'SQLite 数据库', ok: dbOk, detail: dbDetail });

  const binCandidates = [cfg.cloudflaredPath, path.join(cfg.dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')].filter(Boolean) as string[];
  let cf = binCandidates.find((p) => fs.existsSync(p));
  if (!cf && process.platform !== 'win32') {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (fs.existsSync(path.join(dir, 'cloudflared'))) {
        cf = path.join(dir, 'cloudflared');
        break;
      }
    }
  }
  results.push({ name: '内置 cloudflared 隧道', ok: cf ? true : 'warn', detail: cf ?? '未安装（可在控制台“隧道”页一键下载，或设置 NEXUS_CLOUDFLARED_PATH）' });

  const portFree = await new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(cfg.port, cfg.bind);
  });
  results.push({ name: `监听 ${cfg.bind}:${cfg.port}`, ok: portFree, detail: portFree ? '端口可用' : '端口已被占用（可设置 NEXUS_PORT 更换）' });

  const exposed = !LOOPBACK.has(cfg.bind);
  const safeExposure = !exposed || Boolean(cfg.adminPassword) || cfg.container;
  results.push({
    name: '公网暴露保护',
    ok: safeExposure ? true : 'warn',
    detail: exposed
      ? `${cfg.bind} 对外监听；${cfg.adminPassword ? '已设置 NEXUS_ADMIN_PASSWORD' : cfg.defaultCredentials ? '使用默认凭据 root/123456 引导（请登录后立即改密）' : '已关闭默认凭据引导，将要求强密码'}`
      : '仅本机监听',
  });

  process.stdout.write(`NexusControl doctor · v${version()}\n\n`);
  for (const r of results) {
    const mark = r.ok === true ? 'OK' : r.ok === 'warn' ? 'WARN' : 'FAIL';
    process.stdout.write(`  [${mark}] ${r.name}: ${r.detail}\n`);
  }
  const failed = results.some((r) => r.ok === false);
  process.stdout.write(`\n${failed ? '存在未通过的检查项。' : '基础检查通过。'}\n`);
  return failed ? 1 : 0;
}

async function main(): Promise<void> {
  if (flags.has('--version') || flags.has('-v') || command === 'version') {
    process.stdout.write(`${version()}\n`);
    return;
  }
  if (flags.has('--help') || flags.has('-h') || command === 'help') {
    process.stdout.write(
      `NexusControl v${version()}\n\n` +
        `用法:\n` +
        `  nexuscontrol                 启动一体化服务端（默认 0.0.0.0:8080，默认账号 root / 密码 123456）\n` +
        `  nexuscontrol server          一体化服务端（默认后台守护运行，日志写入数据目录，不刷屏）\n` +
        `  nexuscontrol server --foreground  前台运行（Docker / systemd / 调试使用）\n` +
        `  nexuscontrol start           启动并确保后台守护运行\n` +
        `  nexuscontrol stop / status   停止 / 查看后台服务状态\n` +
        `  nexuscontrol logs [--lines 100] [--follow]  查看后台日志文件（不丢日志、随时回看）\n` +
        `  nexuscontrol client          启动轻客户端（加 --daemon 可后台运行；--server 指定远端）\n` +
        `  nexuscontrol client --server http://192.168.1.10:8080  指定默认服务端地址\n` +
        `  nexuscontrol --tunnel        绑定 0.0.0.0 并开启 cloudflared 免登录隧道\n` +
        `  nexuscontrol doctor          环境体检（Node、数据目录、SQLite、cloudflared、端口）\n` +
        `  nexuscontrol --version       显示版本\n\n` +
        `常用环境变量:\n` +
        `  NEXUS_BIND=0.0.0.0 NEXUS_PORT=8080 NEXUS_DATA_DIR=./data NEXUS_SERVER_URL=http://... NEXUS_DEFAULT_CREDENTIALS=1\n`,
    );
    return;
  }
  if (command === 'doctor') {
    process.exitCode = await runDoctor();
    return;
  }
  if (command === 'restore-providers' || flags.has('--restore-providers')) {
    const cfg = loadConfig(process.env);
    const mod = await import('./agent-takeover.js');
    const res = await mod.restoreAllNativeFiles(cfg.dataDir);
    process.stdout.write(`[NexusControl] 原生配置恢复完成：检查 ${res.checked} 个接管记录，恢复 ${res.restored} 个（详情已写入数据库）。\n`);
    return;
  }

  const earlyCfg = loadConfig(process.env);
  if (command === 'stop') {
    const r = await stopDaemon(earlyCfg.dataDir, flags.has('--client') ? 'client' : 'server');
    process.stdout.write(`[NexusControl] ${r.message}\n`);
    return;
  }
  if (command === 'status' && !flags.has('--status-foreground')) {
    const st = daemonStatus(earlyCfg.dataDir, flags.has('--client') ? 'client' : 'server');
    process.stdout.write(
      `[NexusControl] 后台服务：${st.running ? `运行中 (PID ${st.pid})` : '未运行'}\n  PID 文件: ${st.pidFile}\n  日志文件: ${st.logFile} (${st.logBytes} bytes)\n`,
    );
    if (st.running) process.stdout.write('\n最近日志：\n' + tailLines(st.logFile, 8) + '\n');
    if (!st.running) process.exitCode = 3;
    return;
  }
  if (command === 'logs') {
    const lines = Number(flagValue('--lines') ?? flagValue('-n') ?? 80);
    const file = daemonPathsForCli(earlyCfg.dataDir, flags.has('--client')).logFile;
    process.stdout.write(tailLines(file, Math.min(Math.max(lines, 1), 5000)) + '\n');
    if (flags.has('--follow') || flags.has('-f')) {
      let offset = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const timer = setInterval(() => {
        try {
          const size = fs.statSync(file).size;
          if (size < offset) offset = 0;
          if (size > offset) {
            const fd = fs.openSync(file, 'r');
            const buf = Buffer.alloc(size - offset);
            fs.readSync(fd, buf, 0, buf.length, offset);
            fs.closeSync(fd);
            offset = size;
            process.stdout.write(buf.toString('utf8'));
          }
        } catch { /* ignore */ }
      }, 500);
      process.on('SIGINT', () => { clearInterval(timer); process.exit(0); });
      return;
    }
    return;
  }

  // 后台守护模式：server / start 默认后台运行，除非显式 --foreground、NEXUS_FOREGROUND=1 或容器环境
  const wantForeground =
    flags.has('--foreground') ||
    process.env.NEXUS_FOREGROUND === '1' ||
    process.env.NEXUS_DAEMON_CHILD === '1' ||
    earlyCfg.container ||
    Number(flagValue('--port') ?? earlyCfg.port) === 0;

  if ((command === 'start' || !command || command === 'server') && !wantForeground) {
    const bind = flagValue('--bind') ?? earlyCfg.bind;
    const port = Number(flagValue('--port') ?? earlyCfg.port);
    try {
      const r = await startDaemon({ dataDir: earlyCfg.dataDir, bind, port, extraArgs: args });
      process.stdout.write(
        `[NexusControl] 服务端已在后台运行${r.alreadyRunning ? '（复用已有进程）' : ''}\n` +
          `  PID: ${r.pid}\n  地址: ${r.url}\n  默认账号: root / 密码: 123456（首次启动默认，登录后可改）\n` +
          `  日志文件: ${r.logFile}\n  查看日志: nexuscontrol logs -n 100\n  停止服务: nexuscontrol stop\n`,
      );
      return;
    } catch (err) {
      process.stderr.write(`[NexusControl] 后台启动失败：${(err as Error).message}\n`);
      process.exit(1);
    }
  }

  // 轻客户端模式：本地只提供静态壳与反向代理，可连接远端服务端或本机内置运行时
  if (command === 'client' || flags.has('--client')) {
    if (flags.has('--daemon') && !wantForeground) {
      const bind = flagValue('--bind') ?? process.env.NEXUS_CLIENT_BIND ?? '127.0.0.1';
      const port = Number(flagValue('--port') ?? process.env.NEXUS_CLIENT_PORT ?? 8081);
      const r = await startDaemon({ dataDir: earlyCfg.dataDir, kind: 'client', bind, port, extraArgs: args });
      process.stdout.write(`[NexusControl] 轻客户端已在后台运行 (PID ${r.pid})\n  打开: ${r.url}\n  日志: ${r.logFile}\n`);
      return;
    }
    const cliServer = flagValue('--server');
    const webDir = new URL('../web', import.meta.url).pathname;
    const cp = createClientProxy({
      webDir,
      bind: flagValue('--bind') ?? process.env.NEXUS_CLIENT_BIND ?? '127.0.0.1',
      port: Number(flagValue('--port') ?? process.env.NEXUS_CLIENT_PORT ?? (process.env.NEXUS_PORT && process.env.NEXUS_PORT !== '8080' ? process.env.NEXUS_PORT : 8081)),
      defaultTarget: cliServer ?? process.env.NEXUS_SERVER_URL,
    });
    const { url } = await cp.start();
    process.stdout.write(
      `[NexusControl] 轻客户端已启动\n  打开: ${url}\n  默认服务端: ${cliServer ?? process.env.NEXUS_SERVER_URL ?? '未指定（登录页填写）'}\n  输入服务器地址 + 用户名 + 密码即可登录，也可切回本机本地运行。\n`,
    );
    const closeClient = async () => {
      await cp.close().catch(() => undefined);
      process.exit(0);
    };
    process.on('SIGINT', () => void closeClient());
    process.on('SIGTERM', () => void closeClient());
    return;
  }

  // --tunnel：绑定 0.0.0.0 并自动拉起 cloudflared quick tunnel（免登录公网地址）
  if (flags.has('--tunnel') || process.env.NEXUS_TUNNEL === '1') {
    if (!process.env.NEXUS_BIND) process.env.NEXUS_BIND = '0.0.0.0';
    if (!process.env.NEXUS_TUNNEL_AUTOSTART) process.env.NEXUS_TUNNEL_AUTOSTART = '1';
    process.stdout.write(`[NexusControl] 隧道模式：绑定 ${process.env.NEXUS_BIND}，启动后自动创建 cloudflared 免登录公网地址\n`);
  }
  if (flagValue('--port')) process.env.NEXUS_PORT = flagValue('--port');
  if (flagValue('--bind')) process.env.NEXUS_BIND = flagValue('--bind');

  const cfg = loadConfig(process.env);

  // 公网暴露保护：未设强密码且关闭默认凭据引导时才拒绝非回环绑定；默认 root/123456 引导时告警放行
  if (!LOOPBACK.has(cfg.bind) && !cfg.adminPassword && !cfg.container && !cfg.defaultCredentials) {
    process.stderr.write(
      `[NexusControl] 拒绝启动：NEXUS_BIND=${cfg.bind} 暴露到非本机地址，且已关闭默认凭据引导（NEXUS_DEFAULT_CREDENTIALS=0）。\n` +
        `请设置 NEXUS_ADMIN_PASSWORD（非交互初始化强密码），或改回 NEXUS_BIND=127.0.0.1。\n`,
    );
    process.exit(1);
  }
  const app = await createApp({ env: process.env });
  if (!LOOPBACK.has(cfg.bind) && app.auth.isDefaultCredentials()) {
    process.stderr.write(`[NexusControl] 安全提示：监听 ${cfg.bind} 且当前为默认初始凭据 root / 123456，请登录后立即在设置中修改密码与用户名！\n`);
  }
  try {
    const { port, url } = await app.start();
    process.stdout.write(
      `[NexusControl] 已启动 (${cfg.mode} 模式)\n` +
        `  地址: ${url}\n` +
        `  绑定: ${cfg.bind}:${port}\n` +
        `  数据: ${cfg.dataDir}\n` +
        `  版本: v${version()}\n` +
        `  初始化: ${app.auth.isInitialized() ? '已完成' : '未完成（首次访问将进入设置向导）'}\n`,
    );
  } catch (err) {
    const e = err as { code?: string; message?: string };
    process.stderr.write(`[NexusControl] 启动失败: ${e.message ?? String(err)}\n`);
    await app.close().catch(() => undefined);
    process.exit(e.code === 'PORT_IN_USE' ? 2 : 1);
  }

  const shutdown = async (sig: string) => {
    process.stdout.write(`[NexusControl] 收到 ${sig}，正在关闭...\n`);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`[NexusControl] 致命错误: ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});

function daemonPathsForCli(dataDir: string, client: boolean) { return { logFile: path.join(dataDir, client ? 'nexus-client.log' : 'nexus-server.log') }; }
