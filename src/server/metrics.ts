import os from 'node:os';
import fs from 'node:fs';
import { Db } from './db.js';
import { Db as DbType } from './db.js';

export interface SystemMetrics {
  ts: string;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  uptimeSec: number;
  cpu: { count: number; load1: number; load5: number; load15: number; systemPct: number; processPct: number; model: string };
  memory: { totalBytes: number; freeBytes: number; usedPct: number };
  disk: { totalBytes: number; freeBytes: number; usedPct: number };
  tasks: { running: number; pending: number; failed: number; completed: number; stuckRunning: number };
  notifications: { pending: number; retrying: number; dead: number };
  dbSizeBytes: number;
}

let lastCpu = { idle: 0, total: 0 };
function sampleCpuPct(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  const dIdle = idle - lastCpu.idle;
  const dTotal = total - lastCpu.total;
  lastCpu = { idle, total };
  return dTotal > 0 ? Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100)) : 0;
}

/** 监控指标（阶段 9 展示层，不自写采集 Agent） */
export function collectMetrics(db: DbType): SystemMetrics {
  const mem = process.memoryUsage();
  let dbSize = 0;
  try {
    dbSize = fs.statSync(`${db.dataDir}/nexus.db`).size;
  } catch {
    dbSize = 0;
  }
  let diskTotal = 0;
  let diskFree = 0;
  try {
    const st = fs.statfsSync(db.dataDir);
    diskTotal = st.blocks * st.bsize;
    diskFree = st.bavail * st.bsize;
  } catch {
    /* 忽略磁盘信息不可用 */
  }
  const counts = db.read((d) => {
    const g = (sql: string) => (d.prepare(sql).get() as { c: number }).c;
    return {
      running: g("SELECT count(*) c FROM tasks WHERE status = 'RUNNING'"),
      pending: g("SELECT count(*) c FROM tasks WHERE status = 'PENDING'"),
      failed: g("SELECT count(*) c FROM tasks WHERE status = 'FAILED'"),
      completed: g("SELECT count(*) c FROM tasks WHERE status = 'COMPLETED'"),
      stuckRunning: g("SELECT count(*) c FROM steps WHERE status = 'RUNNING'"),
      notifPending: g("SELECT count(*) c FROM notifications WHERE status = 'pending'"),
      notifRetrying: g("SELECT count(*) c FROM notifications WHERE status = 'retrying'"),
      notifDead: g("SELECT count(*) c FROM notifications WHERE status = 'dead'"),
    };
  });
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  return {
    ts: new Date().toISOString(),
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    externalBytes: mem.external,
    uptimeSec: Math.round(process.uptime()),
    cpu: {
      count: os.cpus().length,
      load1: os.loadavg()[0],
      load5: os.loadavg()[1],
      load15: os.loadavg()[2],
      systemPct: Math.round(sampleCpuPct()),
      processPct: 0,
      model: os.cpus()[0]?.model ?? 'unknown',
    },
    memory: { totalBytes: totalMem, freeBytes: freeMem, usedPct: Math.round((1 - freeMem / totalMem) * 100) },
    disk: { totalBytes: diskTotal, freeBytes: diskFree, usedPct: diskTotal ? Math.round((1 - diskFree / diskTotal) * 100) : 0 },
    tasks: { running: counts.running, pending: counts.pending, failed: counts.failed, completed: counts.completed, stuckRunning: counts.stuckRunning },
    notifications: { pending: counts.notifPending, retrying: counts.notifRetrying, dead: counts.notifDead },
    dbSizeBytes: dbSize,
  };
}
