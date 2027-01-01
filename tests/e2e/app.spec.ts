import { test, expect, Page } from '@playwright/test';

const PASSWORD = 'E2ePass2027x';

async function firstRun(page: Page) {
  await page.goto('/');
  await page.waitForSelector('[data-action="gate-mode"], form[data-form="login"]');
  if (await page.locator('form[data-form="login"]').count()) {
    // 同一测试服务已被前面的用例初始化：直接登录
    await page.fill('form[data-form="login"] input[name="password"]', PASSWORD);
    await page.click('form[data-form="login"] button');
    await page.waitForSelector('#mascot-main');
    return;
  }
  await page.click('[data-mode="local"]');
  await page.waitForSelector('form[data-form="setup"]');
  await page.fill('form[data-form="setup"] input[name="password"]', PASSWORD);
  await page.fill('form[data-form="setup"] input[name="confirm"]', PASSWORD);
  await page.click('form[data-form="setup"] button');
  await page.waitForSelector('#recovery-code');
  const code = await page.textContent('#recovery-code');
  expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  await page.click('[data-action="recovery-continue"]');
  await page.waitForSelector('#mascot-main');
}

test.describe('NexusControl 首次启动与核心流程', () => {
  test('无默认凭据：首次访问进入模式选择 → 设密码 → 保存恢复密钥 → 进入总览', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('[data-action="gate-mode"]');
    // 未初始化时不能直接登录，页面只提供模式选择
    expect(await page.locator('form[data-form="login"]').count()).toBe(0);
    await firstRun(page);
    await expect(page.locator('.brand')).toContainText('NexusControl');
    await expect(page.locator('#mascot-mood-label')).toContainText('空闲');
    // 刷新后仍保持登录（HttpOnly Cookie）
    await page.reload();
    await page.waitForSelector('#mascot-main');
    expect(await page.locator('.shell').count()).toBe(1);
  });

  test('派发任务 → 三步状态机完成 → 吉祥物变为 success', async ({ page }) => {
    await firstRun(page);
    await page.fill('form[data-form="boot"] textarea[name="instruction"]', '为登录页增加键盘导航支持并补充测试');
    await page.click('form[data-form="boot"] button');
    await page.waitForSelector('.task-card', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.task-card .pill').length > 0);
    const cards = page.locator('.task-card');
    await expect(cards.first()).toContainText('COMPLETED');
    await expect(cards.first()).toContainText('规划');
    await expect(cards.first()).toContainText('编码');
    await expect(cards.first()).toContainText('审查');
    await expect(page.locator('#mascot-side')).toHaveAttribute('src', /sprite\/success/);
  });

  test('外观：切换主题不刷新页面即生效，文字修改刷新生效，非图片背景被拒绝', async ({ page }) => {
    await firstRun(page);
    await page.click('.nav [data-view="appearance"]');
    await page.waitForSelector('.theme-card');
    // 打一个页面内标记，验证切换主题没有整页刷新
    await page.evaluate(() => ((window as any).__noReloadMarker = 'alive'));
    const before = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.click('.theme-card:has-text("午夜紫")');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'midnight');
    expect(await page.evaluate(() => (window as any).__noReloadMarker)).toBe('alive');
    expect(before).toBe('light'); // v0.3 起默认清亮白主题
    // 变量契约生效
    const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    expect(bg).toBe('#0e0a1c');

    // 修改登录页标题
    await page.fill('form[data-form="appearance"] input[name="loginTitle"]', '星河控制台');
    await page.click('form[data-form="appearance"] button');
    await expect(page.locator('.toast').last()).toContainText('外观设置已保存');

    // 上传非图片背景 → 被拒绝
    await page.setInputFiles('#bg-file', { name: 'evil.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
    await page.click('[data-action="bg-upload"]');
    await expect(page.locator('.toast').last()).toContainText('仅支持');

    // 上传合法 PNG → 生效
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 9)]);
    await page.setInputFiles('#bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: png });
    await page.click('[data-action="bg-upload"]');
    await expect(page.locator('.toast').last()).toContainText('背景已上传');

    // 退出后登录页显示自定义标题与吉祥物
    await page.click('[data-action="logout"]');
    await page.waitForSelector('form[data-form="login"]');
    await expect(page.locator('.gate-brand h1')).toHaveText('星河控制台');
    await expect(page.locator('.gate-mascot')).toHaveAttribute('src', /sprite\/idle/);
    // 自定义文字刷新生效
    await page.reload();
    await expect(page.locator('.gate-brand h1')).toHaveText('星河控制台');
  });

  test('降级路径：翻译后端不可用时显示原文与提示（不显示半成品译文）', async ({ page }) => {
    await firstRun(page);
    await page.click('.nav [data-view="models"]');
    await page.waitForSelector('form[data-form="translate"]');
    await page.fill('form[data-form="translate"] textarea[name="text"]', 'Hello from model reply');
    await page.click('form[data-form="translate"] button');
    await page.waitForSelector('.msg.warn');
    await expect(page.locator('.msg.warn')).toContainText('翻译服务暂时不可用');
    await expect(page.locator('.card:has(form[data-form="translate"]) pre.out')).toContainText('Hello from model reply');
    await expect(page.locator('.card:has(form[data-form="translate"])')).not.toContainText('译文：');
  });

  test('移动端：底部 Tab 可见，模型选择明确展示“供应商 · 模型”', async ({ page }) => {
    await firstRun(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.tabbar')).toBeVisible();
    await expect(page.locator('.sidebar')).toBeHidden();
    await page.click('.tabbar [data-view="models"]');
    await page.waitForSelector('form[data-form="provider"]');
    // 添加一个 OpenAI 兼容供应商，模拟绑定自有账号
    await page.fill('form[data-form="provider"] input[name="name"]', 'deepseek');
    await page.fill('form[data-form="provider"] input[name="label"]', 'DeepSeek');
    await page.fill('form[data-form="provider"] input[name="baseUrl"]', 'https://api.deepseek.com');
    await page.fill('form[data-form="provider"] input[name="models"]', 'deepseek-chat, deepseek-reasoner');
    await page.fill('form[data-form="provider"] input[name="apiKey"]', 'sk-e2e-secret');
    await page.click('form[data-form="provider"] button');
    await expect(page.locator('.toast').last()).toContainText('供应商已添加');
    // 供应商 · 模型 选择器
    const picker = page.locator('#model-picker');
    await expect(picker.locator('option')).toContainText(['DeepSeek · deepseek-chat', 'DeepSeek · deepseek-reasoner']);
    await picker.selectOption({ index: 1 });
    await page.click('[data-action="model-pick-test"]');
    await expect(page.locator('.toast').last()).toContainText('DeepSeek · deepseek-chat');
    // 页面不回显 API Key
    const html = await page.content();
    expect(html).not.toContain('sk-e2e-secret');
  });
});
