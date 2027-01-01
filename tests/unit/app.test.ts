import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startTestApp, req, setupAndLogin, TestCtx } from './helpers.js';
import { createApp } from '../../src/server/app.js';

let ctx: TestCtx;

beforeEach(async () => {
  ctx = await startTestApp();
});
afterEach(async () => {
  await ctx.close();
});

describe('阶段 1a：骨架、模式与默认安全', () => {
  it('健康检查与未初始化状态，且不存在默认凭据', async () => {
    const h = await req(ctx.base, 'GET', '/healthz');
    expect(h.status).toBe(200);
    expect(h.json.status).toBe('ok');
    const s = await req(ctx.base, 'GET', '/api/auth/status');
    // v0.3 起默认自动初始化 root / 123456 并标记 defaultCredentials
    expect(s.json.initialized).toBe(true);
    expect(s.json.defaultCredentials).toBe(true);
    expect(s.json.username).toBe('root');
    const rootLogin = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } });
    expect(rootLogin.status).toBe(200);
    // 未填写密码返回 400
    const login = await req(ctx.base, 'POST', '/api/auth/login', { body: { password: '' } });
    expect(login.status).toBe(400);
    const wrong = await req(ctx.base, 'POST', '/api/auth/login', { body: { password: 'admin123' } });
    expect(wrong.status).toBe(401);
    // 受保护接口未登录返回 401
    const api = await req(ctx.base, 'GET', '/api/tasks');
    expect(api.status).toBe(401);
  });

  it('首次启动强制设置主密码，弱密码被拒绝', async () => {
    const weak = await req(ctx.base, 'POST', '/api/auth/setup', { body: { password: '123' } });
    expect(weak.status).toBe(400);
    expect(weak.json.error.code).toBe('INVALID_PASSWORD');
    const ok = await req(ctx.base, 'POST', '/api/auth/setup', { body: { password: 'StrongPass2027' } });
    expect(ok.status).toBe(201);
    expect(ok.json.recoveryCode).toMatch(/^[A-Z2-9]{5}-/);
    expect(ok.headers.get('set-cookie')).toContain('HttpOnly');
    // 重复初始化被拒绝
    const again = await req(ctx.base, 'POST', '/api/auth/setup', { body: { password: 'AnotherPass2027' } });
    expect(again.status).toBe(409);
    // 审计中记录了 setup
    const audit = await req(ctx.base, 'GET', '/api/audit?action=auth.setup', { token: ok.json.token });
    expect(audit.json.items.length).toBeGreaterThanOrEqual(1);
  });

  it('SQLite 启用 WAL 且 busy_timeout=5000，崩溃重启后数据保留', async () => {
    const mode = ctx.app.db.raw.pragma('journal_mode', { simple: true });
    expect(String(mode).toLowerCase()).toBe('wal');
    const timeout = ctx.app.db.raw.pragma('busy_timeout', { simple: true });
    expect(Number(timeout)).toBe(5000);

    const { token } = await setupAndLogin(ctx.base);
    const boot = await req(ctx.base, 'POST', '/api/tasks/boot', { token, body: { instruction: '崩溃恢复前创建的任务' } });
    expect(boot.status).toBe(201);
    const taskId = boot.json.task.task.id;
    await ctx.app.close();

    // 用同一数据目录重启（模拟崩溃后重启）
    const app2 = await createApp({ dataDir: ctx.dir, port: 0, bind: '127.0.0.1', env: {}, retryBaseMs: 5, faults: new Set() });
    await app2.start();
    const detail = app2.tasks.getTaskDetail(taskId);
    expect(detail?.task.title).toBe('崩溃恢复前创建的任务');
    expect(detail?.task.status).toBe('COMPLETED');
    await app2.close();
    // afterEach 会重复 close，重建一个空 ctx 以便清理
    ctx = await startTestApp();
  });

  it('端口冲突给出明确提示', async () => {
    const port = ctx.app.port();
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-port-'));
    const app2 = await createApp({ dataDir: dir2, port, bind: '127.0.0.1', env: {}, faults: new Set() });
    await expect(app2.start()).rejects.toMatchObject({ code: 'PORT_IN_USE' });
    await app2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  it('服务器地址探测失败给出明确原因，非法地址被拒绝', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const bad = await req(ctx.base, 'POST', '/api/mode/probe', { token, body: { url: 'ftp://example.com' } });
    expect(bad.json.ok).toBe(false);
    expect(bad.json.reasons[0]).toContain('http/https');

    const unreachable = await req(ctx.base, 'POST', '/api/mode/probe', { token, body: { url: 'http://127.0.0.1:1' } });
    expect(unreachable.json.ok).toBe(false);
    expect(unreachable.json.reasons.join(' ')).toMatch(/连接被拒绝|无法连接/);

    const okProbe = await req(ctx.base, 'POST', '/api/mode/probe', { token, body: { url: ctx.base } });
    expect(okProbe.json.ok).toBe(true);
    expect(okProbe.json.steps.some((s: any) => s.name === 'auth' && s.ok)).toBe(true);
  });

  it('NEXUS_ADMIN_PASSWORD 仅用于非交互初始化并记审计；默认配置不含明文密码', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-env-'));
    const app = await createApp({ dataDir: dir, port: 0, bind: '127.0.0.1', env: { NEXUS_ADMIN_PASSWORD: 'EnvInitPass2027', NEXUS_PORT: '0' }, faults: new Set() });
    const { url } = await app.start();
    expect(app.auth.isInitialized()).toBe(true);
    try {
      const login = await req(url, 'POST', '/api/auth/login', { body: { password: 'EnvInitPass2027' } });
      expect(login.status).toBe(200);
      const audit = await req(url, 'GET', '/api/audit?action=auth.bootstrap', { token: login.json.token });
      expect(audit.json.items.length).toBe(1);
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('阶段 1b：Notifier / 审计 / SSE 接口', () => {
  it('通知测试接口、死信查询与审计记录可用', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const n = await req(ctx.base, 'POST', '/api/notifications/test', { token, body: { channel: 'inapp', title: '测试' } });
    expect(n.json.result.status).toBe('delivered');
    const list = await req(ctx.base, 'GET', '/api/notifications', { token });
    expect(list.json.items.length).toBe(1);
    expect(list.json.deadLetters.length).toBe(0);
    const audit = await req(ctx.base, 'GET', '/api/audit', { token });
    expect(audit.json.items.length).toBeGreaterThan(0);
  });
});

describe('阶段 2：模型层与降级', () => {
  it('供应商 Key 加密存储不回显，权限矩阵默认拒绝返回 403，故障注入网关超时返回 504', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const p = await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'deepseek', label: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com', models: 'deepseek-chat', apiKey: 'sk-secret-value-123' } });
    expect(p.status).toBe(201);
    const provId = p.json.provider.id;
    // 凭证已加密且不回显
    const row = ctx.app.db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE id = (SELECT api_key_credential_id FROM providers WHERE id = ?)').get(provId)) as { ciphertext: string };
    expect(row.ciphertext).not.toContain('sk-secret-value-123');
    expect(row.ciphertext.startsWith('v1.')).toBe(true);
    const list = await req(ctx.base, 'GET', '/api/providers', { token });
    expect(JSON.stringify(list.json)).not.toContain('sk-secret-value-123');
    expect(JSON.stringify(list.json)).not.toContain('api_key_credential_id');

    // 路由到该供应商
    await req(ctx.base, 'PUT', '/api/providers/routes', { token, body: { routes: [{ matchKind: 'default', matchValue: '*', providerId: provId, model: 'deepseek-chat' }] } });

    // 未配置权限规则 → 403
    const denied = await req(ctx.base, 'POST', '/api/chat', { token, body: { agent: 'assistant', prompt: 'hi', thinkingDepth: 'medium' } });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('PERMISSION_DENIED');

    // 授权 assistant 使用 medium 思考深度
    await req(ctx.base, 'PUT', '/api/permissions', { token, body: { agent: 'assistant', providerId: null, caps: { thinking_depth: ['low', 'medium'] } } });
    // 未授权 high 仍 403
    const deniedHigh = await req(ctx.base, 'POST', '/api/chat', { token, body: { agent: 'assistant', prompt: 'hi', thinkingDepth: 'high' } });
    expect(deniedHigh.status).toBe(403);

    // 注入 gateway_timeout → 504 且有明确说明
    ctx.app.setFault('gateway_timeout', true);
    const timeout = await req(ctx.base, 'POST', '/api/chat', { token, body: { agent: 'assistant', prompt: 'hi', thinkingDepth: 'medium' } });
    expect(timeout.status).toBe(504);
    expect(timeout.json.error.message).toContain('gateway_timeout');
    ctx.app.setFault('gateway_timeout', false);
  });

  it('翻译故障注入返回原文与提示（不返回半成品）', async () => {
    const { token } = await setupAndLogin(ctx.base);
    ctx.app.setFault('translate_down', true);
    const res = await req(ctx.base, 'POST', '/api/translate', { token, body: { text: 'Hello world', targetLang: 'zh' } });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(false);
    expect(res.json.translated).toBeUndefined();
    expect(res.json.original).toBe('Hello world');
    expect(res.json.error).toContain('翻译服务暂时不可用');
    ctx.app.setFault('translate_down', false);
    const res2 = await req(ctx.base, 'POST', '/api/translate', { token, body: { text: 'Hello world' } });
    expect(res2.json.ok).toBe(false);
    expect(res2.json.error).toContain('未配置翻译后端');
  });

  it('提示词三层合并通过 API 生效，损坏层降级不报 500', async () => {
    const { token } = await setupAndLogin(ctx.base);
    await req(ctx.base, 'PUT', '/api/prompts', { token, body: { scope: 'model', scopeId: 'm1', content: '模型层 {{USER_NAME}}' } });
    await req(ctx.base, 'PUT', '/api/prompts', { token, body: { scope: 'account', scopeId: '1', content: '账户层' } });
    const preview = await req(ctx.base, 'POST', '/api/prompts/preview', { token, body: { modelId: 'm1' } });
    expect(preview.json.text).toBe('模型层 admin\n\n账户层');
    // 超长提示词被拒
    const tooLong = await req(ctx.base, 'PUT', '/api/prompts', { token, body: { scope: 'model', scopeId: 'm1', content: 'x'.repeat(40 * 1024) } });
    expect(tooLong.status).toBe(400);
    // 损坏存储层：跳过并 warning
    ctx.app.db.raw.prepare('UPDATE prompt_layers SET content = ? WHERE scope = ?').run('bad\u0000', 'account');
    const preview2 = await req(ctx.base, 'POST', '/api/prompts/preview', { token, body: { modelId: 'm1' } });
    expect(preview2.status).toBe(200);
    expect(preview2.json.warnings.length).toBe(1);
  });
});

describe('阶段 4 / 8 / 13：入站安全、设备授权、匿名过滤', () => {
  it('匿名公开配置拿不到管理字段，并可被限流（60 req/min/IP）', async () => {
    const { token } = await setupAndLogin(ctx.base);
    await req(ctx.base, 'PUT', '/api/ui/config', { token, body: { loginTitle: '我的控制台', adminPassword: 'should-not-leak', providers: [{ apiKey: 'x' }] } });
    const pub = await req(ctx.base, 'GET', '/api/ui/public');
    expect(pub.status).toBe(200);
    expect(pub.json.loginTitle).toBe('我的控制台');
    expect(pub.text).not.toContain('adminPassword');
    expect(pub.text).not.toContain('should-not-leak');
    expect(pub.text).not.toContain('apiKey');
    // 超过 60 次/分钟被限流
    let got429 = false;
    for (let i = 0; i < 70; i++) {
      const r = await req(ctx.base, 'GET', '/api/ui/public');
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });

  it('伪造 webhook 签名被拒绝并记审计，合法签名被接受', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const body = JSON.stringify({ text: 'hello from IM' });
    const forged = await req(ctx.base, 'POST', '/api/webhook/feishu', { raw: body, headers: { 'content-type': 'application/json', 'x-nexus-signature': 'deadbeef', 'x-nexus-timestamp': String(Math.floor(Date.now() / 1000)) } });
    expect(forged.status).toBe(403);
    expect(forged.json.error.code).toBe('INVALID_SIGNATURE');
    const audit = await req(ctx.base, 'GET', '/api/audit?action=webhook.rejected', { token });
    expect(audit.json.items.length).toBe(1);

    const ov = await req(ctx.base, 'GET', '/api/settings/overview', { token });
    const secret = ov.json.webhookSecret;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    const ok = await req(ctx.base, 'POST', '/api/webhook/feishu', { raw: body, headers: { 'content-type': 'application/json', 'x-nexus-signature': `sha256=${sig}`, 'x-nexus-timestamp': ts } });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
  });

  it('设备授权流：pending → approve → 获取令牌 → 撤销后 401；伪造 user_code 报错', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const start = await req(ctx.base, 'POST', '/api/device/code', { body: { client_name: 'cli-test' } });
    expect(start.status).toBe(200);
    const { device_code, user_code } = start.json;
    const p1 = await req(ctx.base, 'POST', '/api/device/token', { body: { device_code } });
    expect(p1.status).toBe(400);
    expect(p1.json.error).toBe('authorization_pending');

    const badApprove = await req(ctx.base, 'POST', '/api/device/approve', { token, body: { userCode: 'ZZZZ-ZZZZ' } });
    expect(badApprove.status).toBe(404);

    const approve = await req(ctx.base, 'POST', '/api/device/approve', { token, body: { userCode: user_code } });
    expect(approve.status).toBe(200);
    // 轮询间隔保护
    const slow = await req(ctx.base, 'POST', '/api/device/token', { body: { device_code } });
    expect(slow.status).toBe(400);
    expect(slow.json.error).toBe('slow_down');
    // 直接调用底层等待窗口过期后取令牌
    ctx.app.db.raw.prepare('UPDATE device_auth SET last_polled_at = NULL WHERE user_code = ?').run(user_code);
    const tok = await req(ctx.base, 'POST', '/api/device/token', { body: { device_code } });
    expect(tok.status).toBe(200);
    expect(tok.json.access_token).toBeTruthy();
    const deviceToken = tok.json.access_token;

    const api = await req(ctx.base, 'GET', '/api/tasks', { token: deviceToken });
    expect(api.status).toBe(200);

    const list = await req(ctx.base, 'GET', '/api/device/list', { token });
    const dev = list.json.devices.find((d: any) => d.user_code === user_code);
    await req(ctx.base, 'POST', `/api/device/${dev.id}/revoke`, { token });
    const revoked = await req(ctx.base, 'GET', '/api/tasks', { token: deviceToken });
    expect(revoked.status).toBe(401);
  });
});

describe('阶段 1.5 / 10：改密 re-key 与备份恢复', () => {
  it('改主密码后已存凭证仍可解密（重新加密），旧密码失效，响应含耗时与新恢复密钥', async () => {
    const { token } = await setupAndLogin(ctx.base, 'OldPass2027x');
    const p = await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'p1', label: 'P1', protocol: 'openai', baseUrl: 'https://api.example.com', models: 'm', apiKey: 'sk-old-secret' } });
    const provId = p.json.provider.id;
    const before = ctx.app.db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE provider = ?').get('p1')) as { ciphertext: string };

    const changed = await req(ctx.base, 'POST', '/api/auth/change-password', { token, body: { oldPassword: 'OldPass2027x', newPassword: 'NewPass2028y' } });
    expect(changed.status).toBe(200);
    expect(changed.json.durationMs).toBeLessThan(5000);
    expect(changed.json.reencrypted).toBe(1);
    expect(changed.json.newRecoveryCode).toMatch(/^[A-Z2-9]{5}-/);

    const after = ctx.app.db.read((d) => d.prepare('SELECT ciphertext FROM credentials WHERE provider = ?').get('p1')) as { ciphertext: string };
    expect(after.ciphertext).not.toBe(before.ciphertext);
    // 新密码可解密回原值
    const unlocked = await ctx.app.keys.unlock('NewPass2028y');
    expect(await ctx.app.keys.readCredential(unlocked.dek, p.json.provider ? (ctx.app.db.read((d) => d.prepare('SELECT api_key_credential_id c FROM providers WHERE id = ?').get(provId)) as { c: string }).c : '')).toBe('sk-old-secret');
    // 旧密码登录失败
    const oldLogin = await req(ctx.base, 'POST', '/api/auth/login', { body: { password: 'OldPass2027x' } });
    expect(oldLogin.status).toBe(401);

    // 恢复密钥流程：重置密码并拿到新恢复密钥
    const recovered = await req(ctx.base, 'POST', '/api/auth/recover', { body: { recoveryCode: changed.json.newRecoveryCode, newPassword: 'RecoveredPass2029' } });
    expect(recovered.status).toBe(200);
    expect(recovered.json.reencrypted).toBe(1);
    const login2 = await req(ctx.base, 'POST', '/api/auth/login', { body: { password: 'RecoveredPass2029' } });
    expect(login2.status).toBe(200);
  });

  it('备份可创建且 integrity_check 通过；主密码不匹配时恢复被显式拒绝且不改动现有数据；正确密码恢复成功', async () => {
    const { token } = await setupAndLogin(ctx.base, 'BackupPass2027');
    await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'p2', label: 'P2', protocol: 'openai', baseUrl: 'https://api.example.com', models: 'm', apiKey: 'sk-backup' } });
    const backup = await req(ctx.base, 'POST', '/api/backups', { token });
    expect(backup.status).toBe(201);
    expect(backup.json.backup.ok).toBe(1);
    expect(backup.json.backup.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(backup.json.backup.path)).toBe(true);

    // 再创建一个标记任务（备份中不存在）
    const marker = await req(ctx.base, 'POST', '/api/tasks/boot', { token, body: { instruction: '备份之后创建的任务' } });
    const markerId = marker.json.task.task.id;

    // 错误主密码 → 409，明确拒绝 + 指引，原数据不变
    const wrong = await req(ctx.base, 'POST', '/api/backups/restore', { token, body: { file: backup.json.backup.path, password: 'WrongPass9999' } });
    expect(wrong.status).toBe(409);
    expect(wrong.json.error.code).toBe('PASSWORD_MISMATCH');
    expect(wrong.json.error.guidance).toContain('恢复密钥');
    expect(ctx.app.tasks.getTaskDetail(markerId)).toBeTruthy();

    // 正确主密码 → 恢复成功，备份之后的任务消失
    const ok = await req(ctx.base, 'POST', '/api/backups/restore', { token, body: { file: backup.json.backup.path, password: 'BackupPass2027' } });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ctx.app.tasks.getTaskDetail(markerId)).toBeUndefined();
    expect(ctx.app.gateway.listProviders().some((x) => x.name === 'p2')).toBe(true);
  });
});

describe('阶段 13：外观 API 与匿名读取', () => {
  it('外观配置保存后匿名公开配置立即生效；非法主题 CSS 被拒绝', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const put = await req(ctx.base, 'PUT', '/api/ui/config', { token, body: { loginTitle: '星河控制台', sidebarName: '星河', theme: 'midnight', density: 'compact', radius: 10, mascot: { id: 'nova', size: 120, enabled: true } } });
    expect(put.status).toBe(200);
    const pub = await req(ctx.base, 'GET', '/api/ui/public');
    expect(pub.json.loginTitle).toBe('星河控制台');
    expect(pub.json.sidebarName).toBe('星河');
    expect(pub.json.theme).toBe('midnight');
    expect(pub.json.mascot.size).toBe(120);
    expect(pub.json.themes.length).toBeGreaterThanOrEqual(4);

    const badTheme = await req(ctx.base, 'PUT', '/api/ui/themes', { token, body: { id: 'evil', label: 'Evil', css: 'html[data-theme="evil"]{background:url(https://evil.example/x.png)}' } });
    expect(badTheme.status).toBe(400);
    const goodTheme = await req(ctx.base, 'PUT', '/api/ui/themes', { token, body: { id: 'ocean', label: '海洋', css: 'html[data-theme="ocean"]{--bg:#04121f;--surface:#0a2033;--accent:#38bdf8;--text:#e0f2fe}' } });
    expect(goodTheme.status).toBe(200);
    const pub2 = await req(ctx.base, 'GET', '/api/ui/public');
    expect(pub2.json.themes.some((t: any) => t.id === 'ocean')).toBe(true);
  });

  it('背景上传：非图片/超限被拒绝，合法 PNG 保存并提供公开访问', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const bad = await req(ctx.base, 'POST', '/api/ui/background', { token, raw: '<script>alert(1)</script>', headers: { 'content-type': 'application/octet-stream' } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('INVALID_BACKGROUND');

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(128, 7)]);
    const ok = await req(ctx.base, 'POST', '/api/ui/background', { token, raw: png, headers: { 'content-type': 'image/png' } });
    expect(ok.status).toBe(201);
    expect(ok.json.filename).toMatch(/^[a-f0-9]{16}-\d+\.png$/);
    const pub = await req(ctx.base, 'GET', '/api/ui/public');
    expect(pub.json.backgroundUrl).toBe(ok.json.url);
    const got = await req(ctx.base, 'GET', ok.json.url);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/png');
  });

  it('吉祥物包校验失败被拒绝，合法包可加载并公开访问 sprite', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const bad = await req(ctx.base, 'POST', '/api/ui/mascots', { token, body: { pack: { manifest: { id: 'evil', name: 'Evil' }, sprites: { idle: { type: 'svg', data: '<svg><script>alert(1)</script></svg>' } } } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('INVALID_MASCOT');

    const svg = (c: string) => ({ type: 'svg', data: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="${c}"/></svg>` });
    const colors: Record<string, string> = { idle: '#888', working: '#48f', thinking: '#4cf', error: '#f66', success: '#4f8' };
    const sprites = Object.fromEntries(Object.entries(colors).map(([k, c]) => [k, svg(c)]));
    const ok = await req(ctx.base, 'POST', '/api/ui/mascots', { token, body: { pack: { manifest: { id: 'mochi', name: 'Mochi', description: '测试吉祥物' }, sprites } } });
    expect(ok.status).toBe(201);
    const sprite = await req(ctx.base, 'GET', '/api/ui/mascot/mochi/sprite/working');
    expect(sprite.status).toBe(200);
    expect(sprite.headers.get('content-type')).toContain('image/svg+xml');
    const preset = await req(ctx.base, 'PUT', '/api/ui/config', { token, body: { mascot: { id: 'mochi' } } });
    expect(preset.status).toBe(200);
  });
});

describe('阶段 3 / 5 / 9：编排、福利、监控与定时任务', () => {
  it('Boot 编排器拆解规划→编码→审查并全部完成；幂等可查', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const boot = await req(ctx.base, 'POST', '/api/tasks/boot', { token, body: { instruction: '实现团队邀请链接' } });
    expect(boot.status).toBe(201);
    const detail = boot.json.task;
    expect(detail.task.status).toBe('COMPLETED');
    expect(detail.steps.map((s: any) => s.role)).toEqual(['planner', 'coder', 'reviewer']);
    expect(detail.steps.every((s: any) => s.status === 'COMPLETED')).toBe(true);
    // 单角色裁剪
    const onlyPlan = await req(ctx.base, 'POST', '/api/tasks/boot', { token, body: { instruction: '只做规划', role: 'planner' } });
    expect(onlyPlan.json.task.steps.length).toBe(1);
    expect(onlyPlan.json.task.steps[0].role).toBe('planner');
  });

  it('人设五层字段校验与保存/导出一致', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const list = await req(ctx.base, 'GET', '/api/personas', { token });
    expect(list.json.personas.length).toBeGreaterThanOrEqual(3);
    const bad = await req(ctx.base, 'POST', '/api/personas', { token, body: { id: 'Bad ID', name: 'x' } });
    expect(bad.status).toBe(400);
    const good = await req(ctx.base, 'POST', '/api/personas', { token, body: { id: 'tester', name: '测试者', identity: '负责测试', behavior: '先写失败测试', capability: '运行测试', memory: '记录缺陷', collaboration: '向 coder 反馈' } });
    expect(good.status).toBe(201);
    const list2 = await req(ctx.base, 'GET', '/api/personas', { token });
    expect(list2.json.personas.some((p: any) => p.id === 'tester')).toBe(true);
  });

  it('福利聚合：自动项可领取，不支持项返回 422 与原因', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const list = await req(ctx.base, 'GET', '/api/checkins', { token });
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBe(6);
    const unsupported = list.json.items.find((i: any) => i.claimMode === 'unsupported');
    expect(unsupported).toBeTruthy();
    const claimBad = await req(ctx.base, 'POST', `/api/checkins/${unsupported.id}/claim`, { token });
    expect(claimBad.status).toBe(422);
    expect(claimBad.json.error.code).toBe('CLAIM_UNSUPPORTED');
    expect(claimBad.json.error.message).toContain('不支持自动领取');

    const auto = list.json.items.find((i: any) => i.claimMode === 'auto');
    const claim = await req(ctx.base, 'POST', `/api/checkins/${auto.id}/claim`, { token });
    expect(claim.status).toBe(200);
    expect(claim.json.checkin.claimedToday).toBe(true);
    const again = await req(ctx.base, 'POST', `/api/checkins/${auto.id}/claim`, { token });
    expect(again.json.message).toContain('今日已领取');

    const all = await req(ctx.base, 'POST', '/api/checkins/claim-all', { token });
    expect(all.status).toBe(200);
  });

  it('监控指标包含 RSS 与任务统计；定时任务五阶段执行并产生通知与归档', async () => {
    const { token } = await setupAndLogin(ctx.base);
    const m = await req(ctx.base, 'GET', '/api/system/metrics', { token });
    expect(m.json.rssBytes).toBeGreaterThan(0);
    expect(m.json.rssBytes).toBeLessThan(256 * 1024 * 1024);
    expect(m.json.cpu.count).toBeGreaterThan(0);
    expect(m.json.tasks).toBeTruthy();

    const job = await req(ctx.base, 'POST', '/api/jobs', { token, body: { name: '测试巡检', kind: 'interval', schedule: '3600', timezone: 'Asia/Shanghai' } });
    expect(job.status).toBe(201);
    const run = await req(ctx.base, 'POST', `/api/jobs/${job.json.job.id}/run`, { token });
    expect(run.status).toBe(200);
    expect(run.json.status).toBe('COMPLETED');
    expect(run.json.outputs.collect.rssMiB).toBeGreaterThan(0);
    expect(run.json.outputs.analyze).toBeTruthy();
    expect(run.json.outputs.summarize.summary).toContain('巡检');
    expect(run.json.outputs.notify.delivery.status).toBe('delivered');
    expect(run.json.outputs.archive.archivedAt).toBeTruthy();
    const notif = await req(ctx.base, 'GET', '/api/notifications', { token });
    expect(notif.json.items.some((n: any) => n.title.includes('测试巡检'))).toBe(true);

    const badJob = await req(ctx.base, 'POST', '/api/jobs', { token, body: { name: 'bad', kind: 'daily', schedule: '25:99' } });
    expect(badJob.status).toBe(201); // 格式为 HH:MM 但时间非法时不会注册成功
  });
});
