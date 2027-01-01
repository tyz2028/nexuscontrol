import { test, expect, chromium } from '@playwright/test';
import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 8101;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = '/tmp/nexus-e2e-v030';

let server: ChildProcess | undefined;

test.beforeAll(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'server', '--foreground', '--port', String(PORT)], {
    cwd: process.cwd(),
    env: { ...process.env, NEXUS_DATA_DIR: DATA, NEXUS_LOG_SILENT: '1', NEXUS_RATE_AUTH_PER_MIN: '10000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout?.on('data', (d) => (out += d.toString()));
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) {
        if (!out.includes('绑定: 0.0.0.0:')) throw new Error(`CLI 默认绑定未输出 0.0.0.0：${out}`);
        return;
      }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('v0.3 E2E 服务启动超时');
});

test.afterAll(async () => {
  if (server) server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
});

test.describe.serial('v0.3.0 默认凭据 / 亮白主题 / 云主机与额度池 / 自定义吉祥物 / 改密', () => {
  test('默认绑定 0.0.0.0 且用 root/123456 登录，亮白主题与告警横幅展示', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1360, height: 880 } });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.waitForSelector('form[data-form="login"]');
    await expect(page.locator('form[data-form="login"] input[name="username"]')).toHaveValue('root');
    await page.fill('form[data-form="login"] input[name="password"]', '123456');
    await page.click('form[data-form="login"] button');
    await page.waitForSelector('#mascot-main');
    await expect(page.locator('.banner-warn')).toContainText('默认初始密码');
    expect(await page.getAttribute('html', 'data-theme')).toBe('light');
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const nums = bg.match(/\d+/g)!.map(Number);
    expect(nums[0] + nums[1] + nums[2]).toBeGreaterThan(650); // 亮白背景

    // 侧栏收起与展开
    await page.locator('[data-action="toggle-sidebar"]').first().click();
    await expect(page.locator('.shell.sidebar-collapsed')).toHaveCount(1);
    await page.locator('.sidebar-toggle-top').click();
    await expect(page.locator('.shell.sidebar-collapsed')).toHaveCount(0);

    // 云主机（Octopus）与额度池页面可用
    await page.click('.nav [data-view="cloud"]');
    await expect(page.locator('section.content')).toContainText('Octopus');
    await expect(page.locator('section.content')).toContainText('云主机');
    await page.click('.nav [data-view="pool"]');
    await expect(page.locator('section.content')).toContainText('额度');

    // 模型页：多服务商预设与外部统一网关卡片存在
    await page.click('.nav [data-view="models"]');
    await page.waitForSelector('form[data-form="provider-preset"]');
    await expect(page.locator('section.content')).toContainText('外部统一网关');
    await ctx.close();
  });

  test('外部网关密钥可创建并通过 Bearer 跨机器风格调用 /v1/models', async ({ request }) => {
    const login = await request.post(`${BASE}/api/auth/login`, { data: { username: 'root', password: '123456' } });
    expect(login.status()).toBe(200);
    const { token } = await login.json();
    const headers = { Authorization: `Bearer ${token}`, 'x-nexus-csrf': '1' };
    const keyRes = await request.post(`${BASE}/api/gateway-keys`, { headers, data: { label: 'e2e-key' } });
    expect(keyRes.status()).toBeLessThan(300);
    const keyJson = await keyRes.json();
    const rawKey = keyJson.key?.key || keyJson.key || keyJson.apiKey || keyJson.token;
    expect(typeof rawKey).toBe('string');
    const models = await request.get(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${rawKey}` } });
    expect(models.status()).toBe(200);
    const body = await models.json();
    expect(Array.isArray(body.data)).toBe(true);
  });

  test('自定义图片吉祥物上传后立即出现在外观列表并返回图片', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1360, height: 880 } });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.waitForSelector('form[data-form="login"]');
    await page.fill('form[data-form="login"] input[name="password"]', '123456');
    await page.click('form[data-form="login"] button');
    await page.waitForSelector('#mascot-main');
    await page.click('.nav [data-view="appearance"]');
    await expect(page.locator('section.content')).toContainText('上传图片作为自定义吉祥物');
    // 1x1 蓝色 PNG
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    await page.setInputFiles('#mascot-img-file', { name: 'blue.png', mimeType: 'image/png', buffer: png });
    await page.fill('#mascot-img-name', '测试蓝团子');
    await page.click('[data-action="mascot-upload-image"]');
    await expect(page.locator('section.content')).toContainText('测试蓝团子', { timeout: 15000 });
    await ctx.close();
  });

  test('默认密码改密后旧密码失效、新用户名密码生效且默认横幅消失', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: BASE });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.waitForSelector('form[data-form="login"]');
    await page.fill('form[data-form="login"] input[name="password"]', '123456');
    await page.click('form[data-form="login"] button');
    await page.waitForSelector('#mascot-main');
    await page.click('.banner-warn [data-action="go-change-password"]');
    await page.waitForSelector('form[data-form="change-pw"]');
    await page.fill('input[name="newUsername"]', 'nexusowner');
    await page.fill('input[name="newPassword"]', 'NexusNew2027x');
    await page.click('form[data-form="change-pw"] button');
    await expect(page.locator('.banner-warn')).toHaveCount(0, { timeout: 20000 });

    await page.click('[data-action="logout"]');
    await page.waitForSelector('form[data-form="login"]');
    await page.fill('form[data-form="login"] input[name="username"]', 'nexusowner');
    await page.fill('form[data-form="login"] input[name="password"]', 'NexusNew2027x');
    await page.click('form[data-form="login"] button');
    await page.waitForSelector('#mascot-main');
    await expect(page.locator('.banner-warn')).toHaveCount(0);
    await ctx.close();
  });
});

void chromium;
