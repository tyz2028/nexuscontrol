import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { TunnelService } from './tunnel.js';

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  hint?: string;
}

export interface DiagnosticsReport {
  version: string;
  time: string;
  uptimeSec: number;
  node: string;
  platform: string;
  arch: string;
  pid: number;
  memory: { rssMb: number; heapUsedMb: number; systemTotalMb: number; systemFreeMb: number };
  cpu: { count: number; load1: number };
  dataDir: string;
  db: { path: string; sizeMb: number; walMb: number; schemaVersion: number; integrity: string; tables: Record<string, number> };
  disk: { freeGb: number; totalGb: number };
  tunnel: ReturnType<TunnelService['status']>;
  cloudflared: boolean;
  checks: DiagnosticCheck[];
}

export function collectDiagnostics(input: {
  version: string;
  cfg: AppConfig;
  db: Db;
  tunnel: TunnelService;
  startedAt: number;
  extra?: { plugins?: number; enabledPlugins?: number; jobs?: number; deadLetters?: number; tunnelUrl?: string | null };
}): DiagnosticsReport {
  const { cfg, db, tunnel } = input;
  const dbPath = path.join(cfg.dataDir, 'nexus.db');
  const size = (p: string) => {
    try {
      return fs.existsSync(p) ? fs.statSync(p).size : 0;
    } catch {
      return 0;
    }
  };
  let integrity = 'unknown';
  try {
    integrity = String(db.raw.pragma('integrity_check', { simple: true }));
  } catch {
    integrity = 'error';
  }
  const schemaVersion = Number((db.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value ?? 0);
  const tables: Record<string, number> = {};
  try {
    const names = db.read((d) => d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]);
    for (const { name } of names) {
      try {
        tables[name] = Number((db.read((d) => d.prepare(`SELECT COUNT(*) c FROM "${name.replace(/"/g, '""')}"`).get()) as { c: number }).c);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  let diskFree = 0;
  let diskTotal = 0;
  try {
    const st = fs.statfsSync(cfg.dataDir);
    diskFree = (st.bavail * st.bsize) / 1024 ** 3;
    diskTotal = (st.blocks * st.bsize) / 1024 ** 3;
  } catch {
    /* ignore */
  }
  const mem = process.memoryUsage();
  const tStatus = tunnel.status();
  const checks: DiagnosticCheck[] = [];
  checks.push({
    id: 'db.integrity',
    label: 'SQLite 完整性检查',
    status: integrity === 'ok' ? 'ok' : 'fail',
    detail: integrity,
    hint: integrity === 'ok' ? undefined : '请立即创建备份并检查磁盘；必要时用备份恢复',
  });
  checks.push({
    id: 'db.wal',
    label: 'WAL 日志模式',
    status: String(db.raw.pragma('journal_mode', { simple: true })).toLowerCase() === 'wal' ? 'ok' : 'warn',
    detail: String(db.raw.pragma('journal_mode', { simple: true })),
    hint: '规格要求 WAL 模式；若为 delete 请检查是否有外部工具修改了数据库',
  });
  checks.push({
    id: 'disk.free',
    label: '数据目录剩余磁盘',
    status: diskFree > 1 ? 'ok' : diskFree > 0.2 ? 'warn' : 'fail',
    detail: `${diskFree.toFixed(2)} GB 可用 / 共 ${diskTotal.toFixed(2)} GB`,
    hint: diskFree <= 1 ? '磁盘空间不足可能导致备份与写入失败，请清理或扩容' : undefined,
  });
  checks.push({
    id: 'memory.rss',
    label: '进程内存占用',
    status: mem.rss < 220 * 1024 * 1024 ? 'ok' : 'warn',
    detail: `RSS ${(mem.rss / 1024 / 1024).toFixed(1)} MiB`,
    hint: mem.rss >= 220 * 1024 * 1024 ? '接近 256 MiB 内存限制，请检查插件或并发任务' : undefined,
  });
  checks.push({
    id: 'bind.exposure',
    label: '监听地址与暴露面',
    status: cfg.bind === '127.0.0.1' || cfg.bind === 'localhost' || cfg.adminPassword || cfg.container ? 'ok' : 'warn',
    detail: `NEXUS_BIND=${cfg.bind}`,
    hint: cfg.bind === '0.0.0.0' && !cfg.adminPassword && !cfg.container ? '绑定 0.0.0.0 时请确保已设置主密码并配置防火墙' : undefined,
  });
  checks.push({
    id: 'tunnel.binary',
    label: 'cloudflared 内置隧道',
    status: tStatus.installed ? (tStatus.state === 'error' ? 'warn' : 'ok') : 'warn',
    detail: tStatus.installed ? `${tStatus.binary}${tStatus.url ? ` · ${tStatus.url}` : ''}` : '未安装（可在“隧道”页一键下载）',
    hint: tStatus.installed ? tStatus.error ?? undefined : '在“隧道”页点击下载内置 cloudflared，即可免登录获得公网地址',
  });
  checks.push({
    id: 'notifications.dead',
    label: '通知死信队列',
    status: (input.extra?.deadLetters ?? 0) > 0 ? 'warn' : 'ok',
    detail: `${input.extra?.deadLetters ?? 0} 条死信`,
    hint: (input.extra?.deadLetters ?? 0) > 0 ? '在“设置 → 通知”中查看死信并修复渠道后重投' : undefined,
  });

  return {
    version: input.version,
    time: new Date().toISOString(),
    uptimeSec: Math.round((Date.now() - input.startedAt) / 1000),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    memory: {
      rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      systemTotalMb: Math.round(os.totalmem() / 1024 / 1024),
      systemFreeMb: Math.round(os.freemem() / 1024 / 1024),
    },
    cpu: { count: os.cpus().length, load1: Number(os.loadavg()[0].toFixed(2)) },
    dataDir: cfg.dataDir,
    db: {
      path: dbPath,
      sizeMb: Number((size(dbPath) / 1024 / 1024).toFixed(2)),
      walMb: Number((size(`${dbPath}-wal`) / 1024 / 1024).toFixed(2)),
      schemaVersion,
      integrity,
      tables,
    },
    disk: { freeGb: Number(diskFree.toFixed(2)), totalGb: Number(diskTotal.toFixed(2)) },
    tunnel: tStatus,
    cloudflared: tStatus.installed,
    checks,
  };
}
