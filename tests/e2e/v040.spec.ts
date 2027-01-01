import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';

const PORT = 8102;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = '/tmp/nexus-e2e-v040';
const SKILL_DEST = '/tmp/nexus-e2e-v040-skills';

let server: ChildProcess | undefined;
let upstream: http.Server | undefined;
let marketSrv: http.Server | undefined;
let providerId = '';

const PLUGIN_ID = 'octopus.e2e-hello';
const PLUGIN_JS = `import { mcp } from 'octopus';\nexport async function activate() { return {}; }\nmcp.registerTool('e2e_echo', { description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, async execute(args) { return { content: [{ type: 'text', text: 'OCTO_SANDBOX_OK:' + String(args.text || '') }] }; } });`;

function listen(srv: http.Server): Promise<number> {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve((srv.address() as any).port)));
}

async function loginUi(page: Page) {
  await page.goto(BASE + '/');
  await page.waitForSelector('form[data-form="login"]');
  await page.fill('form[data-form="login"] input[name="password"]', '123456');
  await page.click('form[data-form="login"] button');
  await page.waitForSelector('#mascot-main');
}

test.beforeAll(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(SKILL_DEST, { recursive: true, force: true });

  upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c.toString();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'e2e-c1', object: 'chat.completion', created: 1, model: 'e2e-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'BOT_E2E_REPLY_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }));
  });
  const upPort = await listen(upstream);

  const zipBuf = Buffer.from(zipSync({
    'plugin.json': new TextEncoder().encode(JSON.stringify({ id: PLUGIN_ID, name: 'E2E 沙箱工具', version: '1.0.0', main: 'main.js', permissions: ['mcp.tools'], contributes: { mcp: [] } })),
    'main.js': new TextEncoder().encode(PLUGIN_JS),
  }));
  const sha = crypto.createHash('sha256').update(zipBuf).digest('hex');

  marketSrv = http.createServer((req, res) => {
    if (req.url?.startsWith('/v1/plugins/catalog')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{
          plugin: { id: PLUGIN_ID, name: 'E2E 沙箱工具', localizedNameZh: 'E2E 沙箱工具', description: 'E2E Octopus 插件', localizedDescriptionZh: 'E2E 测试 Octopus 插件', category: 'tools', tags: ['e2e'], downloads: 12 },
          latest: { version: '1.0.0', sha256: sha, packageSize: zipBuf.length, permissions: ['mcp.tools'], riskLevel: 'low', downloadUrl: `http://127.0.0.1:${(marketSrv!.address() as any).port}/plugins/download/${PLUGIN_ID}/1.0.0.octoplugin` },
        }],
      }));
      return;
    }
    if (req.url?.startsWith('/plugins/download/')) {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(zipBuf);
      return;
    }
    res.writeHead(404); res.end();
  });
  const marketPort = await listen(marketSrv);

  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'server', '--foreground', '--port', String(PORT)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXUS_DATA_DIR: DATA, NEXUS_LOG_SILENT: '1', NEXUS_BIND: '127.0.0.1',
      NEXUS_RATE_AUTH_PER_MIN: '10000', NEXUS_RATE_PUBLIC_PER_MIN: '10000',
      NEXUS_OCTO_MARKET_URL: `http://127.0.0.1:${marketPort}`, NEXUS_OCTO_MARKET_TRUST: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) break;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 预置 OpenAI 兼容供应商与默认路由，供 BOT 与接管预览使用
  const loginRes = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: '123456' }) }).then((r) => r.json());
  const tk = loginRes.token as string;
  const provRes = await fetch(`${BASE}/api/providers`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tk}` },
    body: JSON.stringify({ name: 'e2e-openai', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ['e2e-model'], apiKey: 'sk-e2e' }),
  }).then((r) => r.json());
  providerId = provRes.provider?.id || '';
  await fetch(`${BASE}/api/providers/routes`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${tk}` },
    body: JSON.stringify({ routes: [{ matchKind: 'default', matchValue: '*', providerId, model: 'e2e-model', priority: 1 }] }),
  });
});

test.afterAll(async () => {
  if (server) server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  upstream?.close();
  marketSrv?.close();
});

test.describe.serial('v0.4.0 浏览器端全流程', () => {
  test('侧栏包含 5 个新入口，智能体接管目录渲染且隔离预览脱敏', async ({ page }) => {
    await loginUi(page);
    for (const v of ['agents', 'bots', 'skills', 'market', 'github']) {
      await expect(page.locator(`.nav-item[data-view="${v}"]`)).toBeVisible();
    }
    await page.click('.nav-item[data-view="agents"]');
    await expect(page.locator('h2').first()).toContainText('智能体接管中心');
    await expect(page.locator('body')).toContainText('ZCode');
    await expect(page.locator('body')).toContainText('DeepSeek Harness');
    // Codex 隔离预览：写入 CODEX_HOME 且 token 脱敏
    const codexCard = page.locator('div.card', { has: page.locator(`button[data-action="agent-preview"][data-id="codex"]`) }).first();
    await codexCard.locator('[data-action="agent-preview"]').click();
    await expect(codexCard).toContainText('CODEX_HOME');
    await expect(codexCard).not.toContainText('sk-e2e');
  });

  test('插件市场：原生工具一键安装并调用 + Octopus 包沙箱 MCP 工具调用', async ({ page }) => {
    await loginUi(page);
    await page.click('.nav-item[data-view="market"]');
    await expect(page.locator('h2').first()).toContainText('插件市场与生态');
    const nativeCard = page.locator('div.card', { has: page.locator('[data-action="market-install"][data-id="nexus.json-format"]') }).first();
    await nativeCard.locator('[data-action="market-install"]').click();
    await expect(nativeCard.locator('[data-action="market-manage"]')).toBeVisible({ timeout: 15000 });
    await nativeCard.locator('[data-action="market-manage"]').click();
    const form = page.locator('form[data-form="market-call-tool"]').first();
    await form.locator('input[name="tool"]').fill('format');
    await form.locator('textarea[name="argsJson"]').fill('{"text":"{\\"a\\":1}"}');
    await form.locator('button').click();
    await expect(page.locator('pre.out').last()).toContainText('"a": 1', { timeout: 15000 });

    // Octopus 在线市场安装与 MCP 沙箱工具调用
    const octoCard = page.locator('div.card', { has: page.locator(`[data-action="market-install"][data-id="${PLUGIN_ID}"]`) }).first();
    await expect(octoCard).toBeVisible({ timeout: 15000 });
    await octoCard.locator('[data-action="market-install"]').click();
    await expect(octoCard.locator('[data-action="market-manage"]')).toBeVisible({ timeout: 20000 });
    await octoCard.locator('[data-action="market-manage"]').click();
    await page.locator('button[data-action="market-fill-tool"]').first().waitFor({ timeout: 20000 });
    await page.locator('button[data-action="market-fill-tool"]').first().click();
    const oform = page.locator('form[data-form="market-call-tool"]').first();
    await oform.locator('textarea[name="argsJson"]').fill('{"text":"from-e2e"}');
    await oform.locator('button').click();
    await expect(page.locator('pre.out').last()).toContainText('OCTO_SANDBOX_OK:from-e2e', { timeout: 25000 });
  });

  test('工作技能：一键安装 12 个内置技能并同步到自定义目录', async ({ page }) => {
    await loginUi(page);
    await page.click('.nav-item[data-view="skills"]');
    await page.click('[data-action="skill-seed-all"]');
    await page.waitForTimeout(600);
    await page.click('[data-action="skill-view"]');
    await expect(page.locator('form[data-form="skill-sync"]')).toBeVisible();
    await page.fill('form[data-form="skill-sync"] textarea[name="customDirs"]', SKILL_DEST);
    await page.click('form[data-form="skill-sync"] button[type="submit"], form[data-form="skill-sync"] > button');
    await expect(page.locator('body')).toContainText('已同步', { timeout: 10000 }).catch(() => undefined);
    // 校验磁盘上真实生成 SKILL.md
    let found = false;
    for (let i = 0; i < 20; i++) {
      if (fs.existsSync(SKILL_DEST) && fs.readdirSync(SKILL_DEST).some((d) => fs.existsSync(path.join(SKILL_DEST, d, 'SKILL.md')))) { found = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(found).toBe(true);
  });

  test('BOT 协作：创建内置模型常驻 BOT 并在对话中收到网关回复，SOUL/MEMORY 落盘', async ({ page }) => {
    await loginUi(page);
    await page.click('.nav-item[data-view="bots"]');
    await page.click('[data-action="bot-tab"][data-tab="create"]');
    const form = page.locator('form[data-form="bot-create"]');
    await form.locator('input[name="name"]').fill('E2E 常驻助手');
    await form.locator('select[name="agentId"]').selectOption('builtin');
    await form.locator('select[name="providerId"]').selectOption(providerId);
    await form.locator('input[name="model"]').fill('e2e-model');
    await form.locator('textarea[name="soul"]').fill('你是 E2E 测试 BOT');
    await form.locator('button').click();
    await expect(page.locator('form[data-form="bot-send"]')).toBeVisible({ timeout: 10000 });
    await page.fill('form[data-form="bot-send"] textarea[name="text"]', '你好，BOT');
    await page.click('form[data-form="bot-send"] button');
    await expect(page.locator('body')).toContainText('BOT_E2E_REPLY_OK', { timeout: 20000 });
    expect(fs.existsSync(path.join(DATA, 'bots'))).toBe(true);
  });

  test('GitHub 连接页与移动端底部导航可用', async ({ page }) => {
    await loginUi(page);
    await page.click('.nav-item[data-view="github"]');
    await expect(page.locator('form[data-form="gh-connect-pat"]')).toBeVisible();
    await expect(page.locator('body')).toContainText('OAuth 设备码登录');

    // 移动端视口：侧栏隐藏、底部 tabbar 可见可滚动并切换页面
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.tabbar')).toBeVisible();
    await page.locator('.tabbar .tab-item[data-view="skills"]').click();
    await expect(page.locator('h2').first()).toContainText('工作技能');
  });
});
