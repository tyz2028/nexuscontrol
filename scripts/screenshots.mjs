// 生成 README / 文档使用的成品截图（需要本机有 /usr/bin/chromium 或 CHROMIUM_PATH）
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.SHOT_PORT || 8123);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = '/tmp/nexus-shots';
const OUT = path.resolve('docs/screenshots');
const PASSWORD = 'ShotsPass2027x';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(path.join(DATA, 'plugin-dev', 'demo'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'plugin-dev', 'demo', 'plugin.json'), JSON.stringify({ id: 'demo', name: '日报汇总插件', version: '1.0.0', description: '把当天任务汇总为日报', entry: 'index.js', permissions: [], skills: [{ name: 'daily-report', description: '生成结构化日报' }] }));
fs.writeFileSync(path.join(DATA, 'plugin-dev', 'demo', 'index.js'), 'module.exports = { tools: { report: async (input) => ({ title: "日报", items: input.items || [] }) } };');

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'server', '--foreground'], {
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_DEFAULT_CREDENTIALS: '0', NEXUS_BIND: '127.0.0.1', NEXUS_DATA_DIR: DATA, NEXUS_PORT: String(PORT), NEXUS_LOG_SILENT: '1', NEXUS_RATE_AUTH_PER_MIN: '10000', NEXUS_RATE_PUBLIC_PER_MIN: '10000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(d));

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('服务启动超时');
}

async function main() {
  await waitHealth();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const shot = async (name) => {
    await sleep(450);
    await page.screenshot({ path: path.join(OUT, name), fullPage: false });
    console.log('已保存', name);
  };

  await page.goto(BASE);
  await page.waitForSelector('[data-action="gate-mode"]');
  await shot('01-setup-mode.png');
  await page.click('[data-mode="local"]');
  await page.waitForSelector('form[data-form="setup"]');
  await page.fill('form[data-form="setup"] input[name="password"]', PASSWORD);
  await page.fill('form[data-form="setup"] input[name="confirm"]', PASSWORD);
  await page.click('form[data-form="setup"] button');
  await page.waitForSelector('#recovery-code');
  await shot('02-recovery-key.png');
  await page.click('[data-action="recovery-continue"]');
  await page.waitForSelector('#mascot-main');

  // 种子演示数据
  const token = await page.evaluate(() => document.cookie);
  void token;
  const apiCall = async (method, p, body) => {
    const res = await page.evaluate(
      async ({ method, p, body }) => {
        const r = await fetch(p, { method, headers: { 'content-type': 'application/json', 'x-nexus-csrf': '1' }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
        return { status: r.status, json: await r.json().catch(() => null) };
      },
      { method, p, body },
    );
    return res;
  };
  await apiCall('POST', '/api/providers', { name: 'openai', label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', models: 'gpt-4o-mini,gpt-4o', apiKey: 'sk-demo' });
  await apiCall('POST', '/api/providers', { name: 'ollama', label: '本地 Ollama', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: 'qwen2.5:7b' });
  await apiCall('PUT', '/api/providers/routes', { routes: [{ matchKind: 'default', matchValue: '*', providerId: (await apiCall('GET', '/api/providers')).json.providers[0].id, model: 'gpt-4o-mini', priority: 100 }] });
  await apiCall('POST', '/api/tasks/boot', { instruction: '为登录页增加键盘导航支持并补充测试', thinkingDepth: 'medium' });
  await apiCall('POST', '/api/plugins/install', { dir: path.join(DATA, 'plugin-dev', 'demo') });
  await apiCall('POST', '/api/nodes', { name: '备用节点 · 新加坡', url: 'https://node-sg.example.com' });
  await apiCall('POST', '/api/budgets', { scope: 'global', window: 'month', limitUsd: 20, thresholds: [80, 100] });

  await page.click('.nav [data-view="overview"]');
  await page.waitForSelector('#mascot-main');
  await shot('03-dashboard.png');
  await page.click('.nav [data-view="tasks"]');
  await page.waitForSelector('.task-card');
  await shot('03-tasks.png');
  await page.click('.nav [data-view="models"]');
  await page.waitForSelector('form[data-form="provider"]');
  await shot('04-models.png');
  await page.click('.nav [data-view="cloud"]');
  await page.waitForSelector('form[data-form="octo-email-send"], [data-action="octo-device-start"]');
  await sleep(400);
  await shot('16-cloud.png');
  await page.click('.nav [data-view="pool"]');
  await sleep(800);
  await shot('17-pool.png');
  await page.click('.nav [data-view="checkins"]');
  await sleep(600);
  await shot('05-checkins.png');
  // v0.4.0 新页面种子与截图
  await apiCall('POST', '/api/market/plugins/nexus.json-format/install', {});
  await apiCall('POST', '/api/market/plugins/nexus.text-toolkit/install', {});
  await apiCall('POST', '/api/skill-library/seed', {});
  await apiCall('POST', '/api/bots', { name: '主力接管 BOT', agentId: 'builtin', templateId: 'coder', soul: '负责接管 Codex / Claude Code 等编码智能体完成开发任务。' });
  await page.click('.nav [data-view="agents"]');
  await page.waitForSelector('text=智能体接管中心');
  await shot('18-agents.png');
  await page.click('.nav [data-view="market"]');
  await page.waitForSelector('text=插件市场与生态');
  await sleep(600);
  await shot('19-market.png');
  await page.click('.nav [data-view="bots"]');
  await page.waitForSelector('text=BOT 常驻智能体团队');
  await shot('20-bots.png');
  await page.click('.nav [data-view="skills"]');
  await page.waitForSelector('text=工作技能');
  await shot('21-skills.png');
  await page.click('.nav [data-view="plugins"]');
  await page.waitForSelector('tr:has-text("日报汇总插件")');
  await shot('11-plugins.png');
  await page.click('.nav [data-view="infra"]');
  await page.waitForSelector('.tunnel-card');
  await shot('12-infra.png');
  await page.click('.nav [data-view="ops"]');
  await page.waitForSelector('text=系统诊断');
  await shot('13-ops.png');
  await page.click('.nav [data-view="monitor"]');
  await page.waitForSelector('form[data-form="job"]');
  await shot('06-monitor.png');
  await page.click('.nav [data-view="appearance"]');
  await page.waitForSelector('.theme-card');
  await shot('07-appearance.png');
  await page.click('.nav [data-view="settings"]');
  await page.waitForSelector('form[data-form="change-pw"]');
  await shot('08-settings.png');

  // GitHub 桌面端截图
  await page.click('.nav [data-view="github"]');
  await page.waitForSelector('form[data-form="gh-connect-pat"]');
  await shot('22-github.png');

  // 移动端
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const m = await mctx.newPage();
  await m.goto(BASE);
  await m.waitForSelector('form[data-form="login"]');
  await m.fill('form[data-form="login"] input[name="password"]', PASSWORD);
  await m.click('form[data-form="login"] button');
  await m.waitForSelector('#mascot-main');
  await sleep(500);
  await m.screenshot({ path: path.join(OUT, '09-mobile-overview.png') });
  console.log('已保存 09-mobile-overview.png');
  await m.click('.tabbar [data-view="plugins"]');
  await m.waitForSelector('tr:has-text("日报汇总插件")');
  await sleep(400);
  await m.screenshot({ path: path.join(OUT, '14-mobile-plugins.png'), fullPage: false });
  console.log('已保存 14-mobile-plugins.png');
  await m.click('.tabbar [data-view="ops"]');
  await m.waitForSelector('text=系统诊断');
  await sleep(400);
  await m.screenshot({ path: path.join(OUT, '15-mobile-ops.png'), fullPage: false });
  console.log('已保存 15-mobile-ops.png');

  await m.click('.tabbar [data-view="market"]');
  await m.waitForSelector('text=插件市场与生态');
  await sleep(500);
  await m.screenshot({ path: path.join(OUT, '23-mobile-market.png'), fullPage: false });
  console.log('已保存 23-mobile-market.png');

  await browser.close();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    server.kill('SIGTERM');
  });
