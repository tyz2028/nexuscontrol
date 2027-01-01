import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/server/db.js';
import { UIService, buildPublicUiConfig, assertNoForbiddenKeys, validateThemeCss, validateMascotPack, detectImage, PUBLIC_UI_FIELDS, FORBIDDEN_UI_KEYS, BUILTIN_THEMES, DEFAULT_UI_CONFIG, MASCOT_STATES } from '../../src/server/uiconfig.js';

let dir: string;
let db: Db;
let ui: UIService;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ui-'));
  db = new Db(dir);
  ui = new UIService(db, { dataDir: dir } as any);
  await ui.seed();
});
afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

describe('阶段 13：外观配置与匿名过滤（ADR-006）', () => {
  it('公开配置只包含白名单字段，白名单外字段被剔除', () => {
    const stored = {
      ...DEFAULT_UI_CONFIG,
      loginTitle: '我的控制台',
      adminPassword: 'leak-me',
      providers: [{ apiKey: 'sk-123' }],
      users: [{ name: 'admin' }],
      audit: [],
      internalSecret: 'xyz',
    } as any;
    const pub = buildPublicUiConfig(stored, BUILTIN_THEMES.map((t) => ({ id: t.id, label: t.label, description: t.description })), [{ id: 'nova', name: 'Nova', description: 'd' }]);
    const keys = Object.keys(pub);
    for (const k of keys) {
      if (['themes', 'mascots', 'version'].includes(k)) continue;
      expect(PUBLIC_UI_FIELDS as readonly string[]).toContain(k);
    }
    for (const forbidden of FORBIDDEN_UI_KEYS) expect(JSON.stringify(pub)).not.toContain(`"${forbidden}"`);
    expect(pub.loginTitle).toBe('我的控制台');
    expect((pub as any).adminPassword).toBeUndefined();
    expect((pub as any).providers).toBeUndefined();
  });

  it('assertNoForbiddenKeys 命中黑名单字段（含嵌套）即抛错', () => {
    expect(() => assertNoForbiddenKeys({ a: { providers: [] } })).toThrow(/禁止字段/);
    expect(() => assertNoForbiddenKeys({ mascot: { tokens: 'x' } })).toThrow(/禁止字段/);
    expect(() => assertNoForbiddenKeys({ ok: { list: [{ apiKeys: 1 }] } })).toThrow(/禁止字段/);
    expect(() => assertNoForbiddenKeys({ loginTitle: 'ok', mascot: { id: 'nova' } })).not.toThrow();
  });

  it('即使存储被写入敏感字段，公开输出也不泄漏', async () => {
    const cfg = { ...DEFAULT_UI_CONFIG, adminPassword: 'p', providers: [1] } as any;
    await db.set('ui_config', JSON.stringify(cfg));
    const pub = ui.publicConfig();
    expect(JSON.stringify(pub)).not.toContain('adminPassword');
    expect(JSON.stringify(pub)).not.toContain('providers');
  });

  it('主题 CSS 校验：≤100KB、禁 @import、禁外链、必须以 data-theme 作用域声明', async () => {
    expect(validateThemeCss('html[data-theme="x"]{--bg:#000}')).toContain('--bg');
    expect(() => validateThemeCss('@import url("https://evil.com/x.css");')).toThrow(/@import/);
    expect(() => validateThemeCss('html[data-theme="x"]{background:url(https://evil.com/a.png)}')).toThrow(/外部资源/);
    expect(() => validateThemeCss('x'.repeat(101 * 1024))).toThrow(/100KB/);
    await expect(ui.putTheme({ id: 'custom', label: 'Custom', css: 'body{color:red}' })).rejects.toThrow(/data-theme/);
    await ui.putTheme({ id: 'custom', label: 'Custom', css: 'html[data-theme="custom"]{--bg:#101010}' });
    expect(ui.themeCss('custom')).toContain('#101010');
  });

  it('背景图上传：魔数校验 + 5MB 上限 + sha256 文件名 + 时间戳防缓存', async () => {
    expect(detectImage(Buffer.from('not an image'))).toBeNull();
    expect(detectImage(pngBytes)?.ext).toBe('png');
    await expect(ui.saveBackground(Buffer.from('GIF89-not-really'))).rejects.toThrow(/魔数|仅支持/);
    await expect(ui.saveBackground(Buffer.from('<svg></svg>'))).rejects.toThrow();
    const big = Buffer.concat([pngBytes, Buffer.alloc(5 * 1024 * 1024)]);
    await expect(ui.saveBackground(big)).rejects.toThrow(/5MB/);

    const saved = await ui.saveBackground(pngBytes);
    expect(saved.filename).toMatch(/^[a-f0-9]{16}-\d+\.png$/);
    expect(saved.url).toBe(`/api/ui/background/${saved.filename}`);
    expect(ui.backgroundFile(saved.filename)).toBeTruthy();
    expect(ui.backgroundFile('../etc/passwd')).toBeUndefined();
    expect(ui.getConfig().backgroundUrl).toBe(saved.url);
  });

  it('吉祥物包校验：缺少状态 / SVG 脚本 / 外部资源 / 非法图片魔数 均被拒绝', () => {
    const states = Object.fromEntries(MASCOT_STATES.map((s) => [s, { type: 'svg', data: '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"/></svg>' }]));
    expect(validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: states }).manifest.id).toBe('cat');

    const missing = { ...states };
    delete (missing as any).error;
    expect(() => validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: missing })).toThrow(/缺少状态资源: error/);

    const scripted = { ...states, idle: { type: 'svg', data: '<svg><script>alert(1)</script></svg>' } };
    expect(() => validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: scripted })).toThrow(/脚本/);

    const handler = { ...states, idle: { type: 'svg', data: '<svg onload="alert(1)"></svg>' } };
    expect(() => validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: handler })).toThrow(/事件/);

    const external = { ...states, idle: { type: 'svg', data: '<svg><image href="https://evil.com/a.png"/></svg>' } };
    expect(() => validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: external })).toThrow();

    const badImage = { ...states, idle: { type: 'image', data: 'data:image/png;base64,' + Buffer.from('not-png').toString('base64') } };
    expect(() => validateMascotPack({ manifest: { id: 'cat', name: 'Cat' }, sprites: badImage })).toThrow(/魔数/);

    expect(() => validateMascotPack({ manifest: { id: 'Bad Id!', name: 'x' }, sprites: states })).toThrow();
  });

  it('配置更新校验：非法主题/吉祥物/密度/圆角被拒绝', async () => {
    await expect(ui.updateConfig({ theme: 'no-such-theme' })).rejects.toThrow(/主题不存在/);
    await expect(ui.updateConfig({ mascot: { id: 'no-such' } })).rejects.toThrow(/吉祥物不存在/);
    await expect(ui.updateConfig({ density: 'huge' })).rejects.toThrow(/density/);
    await expect(ui.updateConfig({ radius: 999 })).rejects.toThrow(/radius/);
    const next = await ui.updateConfig({ loginTitle: '新标题', mascot: { size: 120 } });
    expect(next.loginTitle).toBe('新标题');
    expect(next.mascot.size).toBe(120);
    expect(next.mascot.id).toBe('nova');
    expect(ui.publicConfig().mascot.states).toEqual([...MASCOT_STATES]);
  });
});
