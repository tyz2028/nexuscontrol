import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const command = args.find((a) => !a.startsWith('-'));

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
      ? `${cfg.bind} 对外监听；${cfg.adminPassword ? '已设置 NEXUS_ADMIN_PASSWORD' : cfg.container ? '容器模式' : '未设置 NEXUS_ADMIN_PASSWORD，启动会被拒绝'}`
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
        `  nexuscontrol                 启动控制台（默认 127.0.0.1:8080）\n` +
        `  nexuscontrol --tunnel        以 0.0.0.0 启动并开启 cloudflared 免登录隧道（需设置 NEXUS_ADMIN_PASSWORD）\n` +
        `  nexuscontrol doctor          环境体检（Node、数据目录、SQLite、cloudflared、端口）\n` +
        `  nexuscontrol --version       显示版本\n\n` +
        `常用环境变量:\n` +
        `  NEXUS_BIND=0.0.0.0 NEXUS_ADMIN_PASSWORD=... NEXUS_PORT=8080 NEXUS_DATA_DIR=./data\n`,
    );
    return;
  }
  if (command === 'doctor') {
    process.exitCode = await runDoctor();
    return;
  }

  // --tunnel：绑定 0.0.0.0 并自动拉起 cloudflared quick tunnel（免登录公网地址）
  if (flags.has('--tunnel') || process.env.NEXUS_TUNNEL === '1') {
    if (!process.env.NEXUS_BIND) process.env.NEXUS_BIND = '0.0.0.0';
    if (!process.env.NEXUS_TUNNEL_AUTOSTART) process.env.NEXUS_TUNNEL_AUTOSTART = '1';
    process.stdout.write(`[NexusControl] 隧道模式：绑定 ${process.env.NEXUS_BIND}，启动后自动创建 cloudflared 免登录公网地址\n`);
  }

  const cfg = loadConfig(process.env);

  // 公网暴露保护：非回环地址必须显式提供 NEXUS_ADMIN_PASSWORD（仅用于非交互初始化）
  if (!LOOPBACK.has(cfg.bind) && !cfg.adminPassword && !cfg.container) {
    process.stderr.write(
      `[NexusControl] 拒绝启动：NEXUS_BIND=${cfg.bind} 将服务暴露到非本机地址，但没有设置 NEXUS_ADMIN_PASSWORD。\n` +
        `请设置环境变量 NEXUS_ADMIN_PASSWORD（非交互初始化主密码），或改回 NEXUS_BIND=127.0.0.1。\n` +
        `提示：docker compose 环境会设置 NEXUS_CONTAINER=1 并自动放行；裸机使用 --tunnel 时请一并提供 NEXUS_ADMIN_PASSWORD。\n`,
    );
    process.exit(1);
  }

  const app = await createApp({ env: process.env });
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
