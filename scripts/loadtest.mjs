#!/usr/bin/env node
/**
 * ADR-010 固定压测口径：
 *   N 并发会话 × M 分钟 × 固定任务序列（创建任务 → 3 步执行 → 查询状态 → 采样 RSS）
 * 输出峰值 RSS（阈值 256MiB）、P95 延迟、错误率、终态残留数，并写入 docs/loadtest-report.md。
 */
import fs from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const BASE = args.base || 'http://127.0.0.1:8099';
const PASSWORD = args.password || 'LoadTest2027x';
const N = Number(args.sessions || 10);
const MINUTES = Number(args.minutes || 0.5);
const OUT = args.out || 'docs/loadtest-report.md';

async function call(path, opts = {}, token) {
  const headers = { 'x-nexus-csrf': '1', ...(opts.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  let body;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const t0 = performance.now();
  const res = await fetch(BASE + path, { method: opts.method || 'GET', headers, body });
  const ms = performance.now() - t0;
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text, ms };
}

async function ensureAuth() {
  let r = await call('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
  if (r.status === 200) return r.json.token;
  r = await call('/api/auth/setup', { method: 'POST', body: { password: PASSWORD } });
  if (r.status === 201) return r.json.token;
  throw new Error(`无法登录或初始化: ${r.status} ${r.text}`);
}

const token = await ensureAuth();
const latencies = [];
let errors = 0;
let requests = 0;
let tasksCreated = 0;
let peakRss = 0;
const samples = [];
let running = true;

async function worker(id) {
  const deadline = Date.now() + MINUTES * 60_000;
  let i = 0;
  while (running && Date.now() < deadline) {
    i++;
    try {
      const boot = await call('/api/tasks/boot', { method: 'POST', body: { instruction: `压测任务 #${id}-${i}：检查缓存与日志` } }, token);
      latencies.push(boot.ms); requests++;
      if (boot.status === 201) tasksCreated++;
      else errors++;
      const taskId = boot.json?.task?.task?.id;
      if (taskId) {
        const detail = await call(`/api/tasks/${taskId}`, {}, token);
        latencies.push(detail.ms); requests++;
        if (detail.status !== 200 || detail.json?.task?.status !== 'COMPLETED') errors++;
      }
    } catch {
      errors++;
      requests++;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function sampler() {
  while (running) {
    try {
      const m = await call('/api/system/metrics', {}, token);
      if (m.status === 200) {
        peakRss = Math.max(peakRss, m.json.rssBytes);
        samples.push({ t: Date.now(), rss: m.json.rssBytes, running: m.json.tasks.running, stuck: m.json.tasks.stuckRunning });
      }
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const samplers = [sampler(), sampler()];
await Promise.all(Array.from({ length: N }, (_, i) => worker(i + 1)));
running = false;
await Promise.all(samplers);
await new Promise((r) => setTimeout(r, 300));

const finalMetrics = (await call('/api/system/metrics', {}, token)).json;
const sorted = [...latencies].sort((a, b) => a - b);
const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
const peakMiB = +(peakRss / 1048576).toFixed(1);
const now = new Date().toISOString();

const report = `# 压测报告（ADR-010）

- 生成时间：${now}
- 参数：N=${N} 并发会话，M=${MINUTES} 分钟，固定任务序列（创建任务 → 3 步执行 → 查询状态 → 采样 RSS）
- 目标：\`${BASE}\`

| 指标 | 结果 | 阈值 | 判定 |
| --- | --- | --- | --- |
| 控制台峰值 RSS | ${peakMiB} MiB | < 256 MiB | ${peakMiB < 256 ? '通过' : '未通过'} |
| 请求总数 | ${requests} | — | — |
| 创建任务数 | ${tasksCreated} | — | — |
| 错误/非终态数 | ${errors} | 0 | ${errors === 0 ? '通过' : '未通过'} |
| 平均延迟 | ${avg.toFixed(1)} ms | — | — |
| P95 延迟 | ${p95.toFixed(1)} ms | — | — |
| 结束时刻 running 残留 Step | ${finalMetrics?.tasks?.stuckRunning ?? 0} | 0 | ${(finalMetrics?.tasks?.stuckRunning ?? 0) === 0 ? '通过' : '未通过'} |
| 结束时刻 RUNNING 任务 | ${finalMetrics?.tasks?.running ?? 0} | 0 | ${(finalMetrics?.tasks?.running ?? 0) === 0 ? '通过' : '未通过'} |

采样点数量：${samples.length}（每 500ms 两次采样取最大值）
`;
fs.writeFileSync(OUT, report);
console.log(report);
console.log(JSON.stringify({ peakMiB, avgMs: +avg.toFixed(1), p95Ms: +p95.toFixed(1), errors, requests, tasksCreated, stuck: finalMetrics?.tasks?.stuckRunning ?? 0 }));
process.exit(0);
