import { test, expect, Page } from '@playwright/test';
import fs from 'node:fs';

const PASSWORD = 'E2ePass2027x';

async function login(page: Page) {
  await page.goto('/');
  await page.waitForSelector('form[data-form="login"]');
  await page.fill('form[data-form="login"] input[name="password"]', PASSWORD);
  await page.click('form[data-form="login"] button');
  await page.waitForSelector('#mascot-main');
}

test.describe('控制面新功能（插件 / 隧道 / 运维 / 移动端 / PWA）', () => {
  test('插件：从本地 plugin-dev 安装、出现 Skills、快速调用成功', async ({ page }) => {
    const dir = '/tmp/nexus-e2e/plugin-dev/e2e-hello';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pathJoin(dir, 'plugin.json'), JSON.stringify({ id: 'e2e-hello', name: 'E2E 问候', version: '1.0.0', entry: 'index.js', skills: [{ name: 'e2e-greet', description: '端到端测试技能' }] }));
    fs.writeFileSync(pathJoin(dir, 'index.js'), 'module.exports = { tools: { echo: async (input) => ({ hi: input.msg || "hello" }) } };');

    await login(page);
    await page.click('.nav [data-view="plugins"]');
    await page.waitForSelector('form[data-form="plugin-local"]');
    await page.fill('form[data-form="plugin-local"] input[name="dir"]', dir);
    await page.click('form[data-form="plugin-local"] button');
    await page.waitForSelector('tr:has-text("E2E 问候")');
    await expect(page.locator('.card', { hasText: 'Skills' })).toContainText('e2e-greet');

    await page.fill('form[data-form="plugin-call"] input[name="tool"]', 'echo');
    await page.fill('form[data-form="plugin-call"] input[name="input"]', '{"msg":"from-e2e"}');
    await page.click('form[data-form="plugin-call"] button');
    await page.waitForSelector('.toast.ok');
    await expect(page.locator('.toast.ok').last()).toContainText('from-e2e');
  });

  test('插件：带权限插件触发审批面板，批准后可调用', async ({ page }) => {
    const dir = '/tmp/nexus-e2e/plugin-dev/e2e-net';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pathJoin(dir, 'plugin.json'), JSON.stringify({ id: 'e2e-net', name: 'E2E Net', version: '1.0.0', entry: 'index.js', permissions: ['net:fetch'] }));
    fs.writeFileSync(pathJoin(dir, 'index.js'), 'module.exports = { tools: { ping: async (i, ctx) => ({ net: typeof ctx.fetch === "function" }) } };');

    await login(page);
    await page.click('.nav [data-view="plugins"]');
    await page.waitForSelector('form[data-form="plugin-local"]');
    await page.fill('form[data-form="plugin-local"] input[name="dir"]', dir);
    await page.click('form[data-form="plugin-local"] button');
    await page.waitForSelector('tr:has-text("E2E Net")');
    // 平衡模式下带权限插件默认停用，先启用
    const row = page.locator('tr', { hasText: 'E2E Net' });
    await row.locator('[data-action="plugin-enable"]').click();
    await page.waitForTimeout(300);

    await page.fill('form[data-form="plugin-call"] input[name="tool"]', 'ping');
    await page.click('form[data-form="plugin-call"] button');
    await page.waitForSelector('text=待审批请求');
    await page.click('[data-action="plugin-approve"]');
    await page.waitForTimeout(400);
    await page.fill('form[data-form="plugin-call"] input[name="tool"]', 'ping');
    await page.click('form[data-form="plugin-call"] button');
    await page.waitForSelector('.toast.ok');
    await expect(page.locator('.toast.ok').last()).toContainText('"net":true');
  });

  test('基础设施页：隧道、SSH、多节点、连接器区域完整渲染', async ({ page }) => {
    await login(page);
    await page.click('.nav [data-view="infra"]');
    await page.waitForSelector('.tunnel-card');
    await expect(page.locator('.tunnel-card')).toContainText('cloudflared 免登录隧道');
    await expect(page.locator('.tunnel-card')).toContainText('cloudflared');
    await expect(page.locator('form[data-form="ssh-host"]')).toBeVisible();
    await expect(page.locator('form[data-form="node"]')).toBeVisible();
    await expect(page.locator('form[data-form="connector"]')).toBeVisible();
    // 添加节点并通过 UI 做健康检查
    await page.fill('form[data-form="node"] input[name="name"]', 'e2e-self');
    await page.fill('form[data-form="node"] input[name="url"]', 'http://127.0.0.1:8099');
    await page.click('form[data-form="node"] button');
    await page.waitForSelector('text=e2e-self');
    const nodeCard = page.locator('.list-item', { hasText: 'e2e-self' });
    await nodeCard.locator('[data-action="node-check"]').click();
    await page.waitForSelector('.toast.ok');
  });

  test('运维页：诊断检查、预算规则、保留策略可保存', async ({ page }) => {
    await login(page);
    await page.click('.nav [data-view="ops"]');
    await page.waitForSelector('text=系统诊断');
    await expect(page.locator('.card', { hasText: '系统诊断' })).toContainText('SQLite 完整性检查');
    await expect(page.locator('.card', { hasText: '系统诊断' })).toContainText('通过');

    await page.fill('form[data-form="budget"] input[name="limitUsd"]', '5');
    await page.click('form[data-form="budget"] button');
    await page.waitForSelector('text=$0.0000 / $5');
    await page.click('[data-action="budget-eval"]');
    await page.waitForTimeout(300);

    await page.fill('form[data-form="retention"] input[name="auditDays"]', '30');
    await page.click('form[data-form="retention"] button');
    await page.waitForSelector('.toast.ok');
  });

  test('运维页：Web 终端通过已登录会话执行命令', async ({ page }) => {
    await login(page);
    await page.click('.nav [data-view="ops"]');
    await page.waitForSelector('[data-action="terminal-connect"]');
    await page.click('[data-action="terminal-connect"]');
    await page.waitForSelector('#terminal-status:has-text("已连接")');
    await page.fill('#terminal-input', 'echo e2e-terminal-ok');
    await page.click('form[data-form="terminal-input"] button');
    await expect(page.locator('#terminal-output')).toContainText('e2e-terminal-ok', { timeout: 10000 });
    await page.click('[data-action="terminal-close"]');
  });

  test('移动端：底部 Tab 可滚动并进入新页面；PWA 清单与图标可用', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);
    await expect(page.locator('.tabbar')).toBeVisible();
    await expect(page.locator('.tabbar [data-view="plugins"]')).toBeVisible();
    await page.click('.tabbar [data-view="infra"]');
    await page.waitForSelector('.tunnel-card');
    const overflow = await page.evaluate(() => {
      const el = document.querySelector('.tabbar');
      return el ? getComputedStyle(el).overflowX : '';
    });
    expect(['auto', 'scroll']).toContain(overflow);

    const manifestHref = await page.getAttribute('link[rel="manifest"]', 'href');
    expect(manifestHref).toBe('/manifest.webmanifest');
    const res = await page.request.get('/manifest.webmanifest');
    expect(res.ok()).toBe(true);
    const manifest = await res.json();
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    const icon = await page.request.get(manifest.icons[0].src);
    expect(icon.ok()).toBe(true);
    expect(icon.headers()['content-type']).toContain('image/png');
  });
});

function pathJoin(...parts: string[]): string {
  return parts.join('/').replace(/\/+/g, '/');
}
