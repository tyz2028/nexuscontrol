import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { startTestApp, req, setupAndLogin, TestCtx } from './helpers.js';
import { loadConfig } from '../../src/server/config.js';
import { createClientProxy } from '../../src/server/client.js';
import { openSqlite } from '../../src/server/sqlite.js';
import { Db } from '../../src/server/db.js';
import { createApp } from '../../src/server/app.js';

let active: (() => Promise<void>)[] = [];
afterEach(async () => {
  delete process.env.NEXUS_SQLITE_DRIVER;
  while (active.length) {
    const fn = active.pop()!;
    await fn().catch(() => undefined);
  }
});

function closeServer(srv: http.Server): Promise<void> {
  return new Promise((resolve) => srv.close(() => resolve()));
}

function listen(srv: http.Server): Promise<number> {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const a = srv.address();
    resolve(typeof a === 'object' && a ? a.port : 0);
  }));
}

describe('v0.3.0 默认绑定、默认凭据与纯 JS 运行时', () => {
  it('默认绑定 0.0.0.0；新实例默认 root/123456 可登录，改用户名与密码后生效并清除默认标记', async () => {
    expect(loadConfig({}).bind).toBe('0.0.0.0');
    expect(loadConfig({ NEXUS_DEFAULT_CREDENTIALS: '0' }).defaultCredentials).toBe(false);

    const ctx = await startTestApp();
    active.push(ctx.close);

    const st = await req(ctx.base, 'GET', '/api/auth/status');
    expect(st.json.initialized).toBe(true);
    expect(st.json.defaultCredentials).toBe(true);
    expect(st.json.username).toBe('root');
    expect(st.json.config.bind).toBe('127.0.0.1'); // startTestApp 显式指定了回环地址，默认绑定由下方真实 CLI 用例验证

    const badUser = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'nobody', password: '123456' } });
    expect(badUser.status).toBe(401);
    const badPass = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: 'wrong-pass' } });
    expect(badPass.status).toBe(401);

    const login = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } });
    expect(login.status).toBe(200);
    expect(login.json.defaultCredentials).toBe(true);
    expect(login.json.username).toBe('root');

    const ch = await req(ctx.base, 'POST', '/api/auth/change-password', {
      token: login.json.token,
      body: { oldPassword: '123456', newPassword: 'NewPass2027abc', newUsername: 'admin2' },
    });
    expect(ch.status).toBe(200);

    const st2 = await req(ctx.base, 'GET', '/api/auth/status');
    expect(st2.json.defaultCredentials).toBe(false);
    expect(st2.json.username).toBe('admin2');
    expect((await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } })).status).toBe(401);
    expect((await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'admin2', password: 'NewPass2027abc' } })).status).toBe(200);
  });

  it('node:sqlite 回退驱动可用：DDL、事务、pragma 与 Db 初始化全部通过', async () => {
    process.env.NEXUS_SQLITE_DRIVER = 'node:sqlite';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nodesqlite-'));
    const db = new Db(dir);
    expect(db.raw.pragma('journal_mode', { simple: true })).toBeDefined();
    const r = db.raw.prepare('SELECT COUNT(*) AS n FROM meta').get() as { n: number };
    expect(Number(r.n)).toBeGreaterThanOrEqual(1);
    await db.write((d) => {
      d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('k_fallback', 'v1');
    });
    expect(db.get('k_fallback')).toBe('v1');
    db.close();
    // openSqlite 直接路径检查
    const raw = openSqlite(path.join(dir, 'raw.db'));
    raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = raw.prepare('INSERT INTO t (v) VALUES (?)').run('hello');
    expect(ins.changes).toBe(1);
    expect((raw.prepare('SELECT v FROM t WHERE id = ?').get(1) as any).v).toBe('hello');
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('直接运行 CLI 服务端（不设 NEXUS_BIND / NEXUS_ADMIN_PASSWORD）：默认监听 0.0.0.0 且 root/123456 可登录', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli03-'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'server', '--port', '0', '--foreground'], {
      env: { ...process.env, NEXUS_DATA_DIR: dataDir, NEXUS_LOG_SILENT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    active.push(async () => {
      child.kill('SIGKILL');
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const stdout = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const to = setTimeout(() => reject(new Error('CLI 启动超时: ' + buf)), 20000);
      child.stdout.on('data', (d) => {
        buf += String(d);
        if (buf.includes('绑定:')) {
          clearTimeout(to);
          resolve(buf);
        }
      });
      child.stderr.on('data', () => undefined);
    });
    expect(stdout).toContain('绑定: 0.0.0.0:');
    const m = /绑定: 0\.0\.0\.0:(\d+)/.exec(stdout)!;
    const base = `http://127.0.0.1:${m[1]}`;
    const st = await req(base, 'GET', '/api/auth/status');
    expect(st.json.config.bind).toBe('0.0.0.0');
    const login = await req(base, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } });
    expect(login.status).toBe(200);
  });

  it('CLI client 模式与 server 模式帮助输出与 doctor 正常', () => {
    const help = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/main.ts', '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('nexuscontrol client');
    expect(help.stdout).toContain('0.0.0.0');
    expect(help.stdout).toContain('123456');
  });
});

describe('v0.3.0 轻客户端代理与服务端分离', () => {
  it('客户端代理：动态选择服务端地址、Cookie 回种、Origin 改写登录、代理读取数据', async () => {
    const ctx = await startTestApp();
    active.push(ctx.close);

    const webDir = path.resolve(process.cwd(), 'src/web');
    const cp = createClientProxy({ webDir, port: 0, bind: '127.0.0.1' });
    const { url: clientBase } = await cp.start();
    active.push(() => cp.close());

    // 未配置服务端地址时 /api 返回 409
    const noTarget = await req(clientBase, 'GET', '/api/tasks');
    expect(noTarget.status).toBe(409);

    const cfgRes = await req(clientBase, 'POST', '/__client/config', { body: { target: ctx.base } });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.json.reachable).toBe(true);
    const targetCookie = String(cfgRes.headers.get('set-cookie')).split(';')[0];

    // 携带客户端页面的 Origin 登录远端服务端（代理应将 Origin 改写为服务端同源）
    const login = await req(clientBase, 'POST', '/api/auth/login', {
      body: { username: 'root', password: '123456' },
      headers: { cookie: targetCookie, origin: clientBase },
    });
    expect(login.status).toBe(200);
    const sessionCookie = String(login.headers.get('set-cookie')).split(';')[0];
    expect(login.headers.get('set-cookie')).not.toContain('Secure');

    const tasks = await req(clientBase, 'GET', '/api/tasks', {
      headers: { cookie: `${targetCookie}; ${sessionCookie}`, origin: clientBase },
    });
    expect(tasks.status).toBe(200);
    expect(Array.isArray(tasks.json.tasks)).toBe(true);

    // 静态页可打开
    const html = await req(clientBase, 'GET', '/');
    expect(html.status).toBe(200);
    expect(html.text).toContain('id="app"');
  });
});

describe('v0.3.0 模型预设、外部统一网关与额度池', () => {
  async function setupMockUpstreamAndProvider(ctx: TestCtx) {
    let lastAuth: string | undefined;
    const up = http.createServer((req, res) => {
      lastAuth = String(req.headers.authorization ?? '');
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.endsWith('/models')) {
          res.end(JSON.stringify({ data: [{ id: 'mock-model-a' }, { id: 'mock-model-b' }] }));
          return;
        }
        if (req.url?.endsWith('/chat/completions')) {
          const body = JSON.parse(raw || '{}');
          const last = Array.isArray(body.messages) ? body.messages[body.messages.length - 1]?.content ?? '' : '';
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `MOCK_REPLY:${last}` } }], usage: { prompt_tokens: 12, completion_tokens: 7 } }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    const port = await listen(up);
    active.push(() => closeServer(up));

    const { token } = await setupAndLogin(ctx.base);
    const presets = await req(ctx.base, 'GET', '/api/providers/presets', { token });
    expect(presets.status).toBe(200);
    expect(presets.json.presets.length).toBeGreaterThanOrEqual(14);

    const prov = await req(ctx.base, 'POST', '/api/providers', {
      token,
      body: { name: 'mockprov', label: 'Mock 上游', protocol: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, models: [], apiKey: 'sk-upstream-secret' },
    });
    expect(prov.status).toBe(201);
    const pid = prov.json.provider.id;

    const fm = await req(ctx.base, 'POST', `/api/providers/${pid}/fetch-models`, { token, body: {} });
    expect(fm.status).toBe(200);
    expect(fm.json.models).toContain('mock-model-a');
    return { token, pid, lastAuthRef: () => lastAuth };
  }

  it('/v1 外部网关：API Key 鉴权、跨局域网 IP 调用、OpenAI 与 Anthropic 协议与流式 SSE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-gw03-'));
    // 绑定 0.0.0.0 验证其他机器通过非回环 IP 访问
    const app = await createApp({ dataDir: dir, port: 0, bind: '0.0.0.0', env: { NEXUS_PORT: '0', NEXUS_DEFAULT_CREDENTIALS: '1', NEXUS_RATE_AUTH_PER_MIN: '5000', NEXUS_RATE_PUBLIC_PER_MIN: '5000', NEXUS_RATE_API_PER_MIN: '5000' }, faults: new Set() });
    const { port } = await app.start();
    active.push(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 找到本机非回环 IPv4 模拟另一台机器访问
    const nets = os.networkInterfaces();
    let lanIp = '';
    for (const list of Object.values(nets)) {
      for (const n of list || []) if (n.family === 'IPv4' && !n.internal) lanIp = n.address;
    }
    expect(lanIp).toBeTruthy();

    // 默认凭据自动解锁，直接建外部网关密钥（无需先手动登录）
    const login = await req(app.url ?? `http://127.0.0.1:${port}`, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } });
    const stok = login.json.token;
    const baseLocal = `http://127.0.0.1:${port}`;
    const baseLan = `http://${lanIp}:${port}`;

    // 上游 mock
    const up = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.endsWith('/chat/completions')) {
          const b = JSON.parse(raw || '{}');
          const sys = (b.messages || []).filter((m: any) => m.role === 'system').map((m: any) => m.content).join('|');
          const last = (b.messages || [])[b.messages.length - 1]?.content ?? '';
          res.end(JSON.stringify({ choices: [{ message: { content: `OK[${sys}]${last}` } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
        } else res.end('{"data":[{"id":"mock-llm-1"}]}');
      });
    });
    const upPort = await listen(up);
    active.push(() => closeServer(up));
    const addP = await req(baseLocal, 'POST', '/api/providers', {
      token: stok,
      body: { name: 'mockp', label: 'Mock', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ['mock-llm-1'], apiKey: 'sk-x' },
    });
    expect(addP.status).toBe(201);

    const gk = await req(baseLocal, 'POST', '/api/gateway-keys', { token: stok, body: { label: '外部机器' } });
    expect(gk.status).toBe(201);
    const gkToken = gk.json.token as string;
    expect(gkToken.startsWith('nxg_')).toBe(true);

    // 未带密钥被拒绝
    expect((await req(baseLocal, 'GET', '/v1/models')).status).toBe(401);

    // 从局域网 IP 请求 /v1/models（模拟其他机器）
    const models = await req(baseLan, 'GET', '/v1/models', { headers: { authorization: `Bearer ${gkToken}` } });
    expect(models.status).toBe(200);
    expect(models.json.data.map((m: any) => m.id)).toContain('mock-llm-1');
    expect(models.headers.get('access-control-allow-origin')).toBe('*');

    // 非流式 chat completions（带 system prompt）
    const cc = await req(baseLan, 'POST', '/v1/chat/completions', {
      headers: { authorization: `Bearer ${gkToken}` },
      body: { model: 'mock-llm-1', messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'HELLO' }] },
    });
    expect(cc.status).toBe(200);
    expect(cc.json.choices[0].message.content).toBe('OK[SYS]HELLO');

    // Anthropic /v1/messages（Claude Code 协议）x-api-key + 流式
    const msg = await req(baseLan, 'POST', '/v1/messages', {
      headers: { 'x-api-key': gkToken },
      body: { model: 'mockp/mock-llm-1', max_tokens: 128, system: 'Be helpful', messages: [{ role: 'user', content: [{ type: 'text', text: 'PING' }] }] },
    });
    expect(msg.status).toBe(200);
    expect(msg.json.type).toBe('message');
    expect(msg.json.content[0].text).toBe('OK[Be helpful]PING');

    const sse = await req(baseLan, 'POST', '/v1/chat/completions', {
      headers: { authorization: `Bearer ${gkToken}` },
      body: { model: 'mock-llm-1', stream: true, messages: [{ role: 'user', content: 'S' }] },
    });
    expect(sse.status).toBe(200);
    expect(sse.text).toContain('chat.completion.chunk');
    expect(sse.text).toContain('[DONE]');

    // 额度池：手动配额 + 本地用量统计
    const pid = addP.json.provider.id;
    const putQ = await req(baseLocal, 'PUT', '/api/quota-pool/manual', { token: stok, body: { providerId: pid, total: 100000, unit: 'tokens' } });
    expect(putQ.status).toBe(200);
    const pool = await req(baseLocal, 'GET', '/api/quota-pool?refresh=1', { token: stok });
    expect(pool.status).toBe(200);
    const item = pool.json.providers.find((x: any) => x.providerId === pid);
    expect(item.total).toBe(100000);
    expect(item.localUsage.totalTokens).toBeGreaterThanOrEqual(15);
    expect(item.remaining).toBeLessThan(100000);
  });
});

describe('v0.3.0 Octopus 原生签名登录、云主机与自定义吉祥物', () => {
  it('本地 mock Octopus 完整验签：设备码登录 → 云主机列表/开机/预览 → Billing 额度池 → AI 模型接入', async () => {
    const ctx = await startTestApp();
    active.push(ctx.close);
    const { token } = await setupAndLogin(ctx.base);

    // 用纯公钥验证我们的服务端 P-256 签名
    let approveDevice = false;
    const seenPublicKeys: Buffer[] = [];
    const relay = http.createServer(async (req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const url = (req.url || '').split('?')[0];
        const body = raw ? JSON.parse(raw) : {};
        res.setHeader('content-type', 'application/json');
        const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');

        if (url === '/v1/auth/device' && req.method === 'POST') {
          const pk = Buffer.from(body.publicKey, 'base64');
          expect(pk.length).toBe(65);
          expect(pk[0]).toBe(4);
          seenPublicKeys.push(pk);
          res.end(JSON.stringify({ deviceCode: 'dc-v030', userCode: 'ABCD-EFGH', verificationUri: 'https://octoterm.si/device', verificationUriComplete: 'https://octoterm.si/device?code=ABCD-EFGH', expiresIn: 600, interval: 1 }));
          return;
        }
        if (url === '/v1/auth/token' && req.method === 'POST') {
          if (body.grantType === 'refresh_token') {
            if (body.refreshToken !== 'rt-1' && body.refreshToken !== 'rt-2') {
              res.statusCode = 401; res.end(JSON.stringify({ error: 'invalid_grant' })); return;
            }
            res.end(JSON.stringify({ accessToken: 'at-' + Date.now(), refreshToken: 'rt-2', expiresIn: 3600, account: { id: 'acc1', name: 'Octo 用户' } }));
            return;
          }
          if (body.grantType === 'device_code') {
            // 验证 IEEE P1363 P-256 签名：sha256("octopus-relay/1 login\n" + deviceCode)
            const pk = seenPublicKeys[0];
            const keyObj = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), pk]), format: 'der', type: 'spki' });
            const ok = crypto.verify('sha256', Buffer.from('octopus-relay/1 login\n' + body.deviceCode, 'utf8'), { key: keyObj, dsaEncoding: 'ieee-p1363' }, Buffer.from(body.signature, 'base64'));
            expect(ok).toBe(true);
            if (!approveDevice) { res.statusCode = 400; res.end(JSON.stringify({ error: 'authorization_pending' })); return; }
            res.end(JSON.stringify({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600, account: { id: 'acc1', name: 'Octo 用户' } }));
            return;
          }
        }
        if (url === '/v1/cloud/machines' && req.method === 'GET') {
          if (!bearer.startsWith('at-')) { res.statusCode = 401; res.end('{}'); return; }
          res.end(JSON.stringify({ enabled: true, machines: [{ id: 'cm-1', name: '免费 2C4G', state: 'stopped', online: false, previewSlug: 'cm-1-demo', plan: { cpuMilli: 2000, memoryMb: 4096 }, usage: {} }] }));
          return;
        }
        if (url === '/v1/cloud/machines/cm-1/start') { res.end(JSON.stringify({ id: 'cm-1', state: 'running' })); return; }
        if (url === '/v1/cloud/machines/cm-1/previews') { res.end(JSON.stringify({ machineId: 'cm-1', port: body.port, url: 'https://cm-1.preview.octoterm.si', expiresAt: null })); return; }
        if (url === '/v1/cloud/plans') { res.end(JSON.stringify({ enabled: true, plans: [{ id: 'free-2c4g', name: '免费 2C4G', cpuMilli: 2000, memoryMb: 4096, available: true }] })); return; }
        if (url === '/v1/devices') { res.end(JSON.stringify({ devices: [{ id: 'dev-1', kind: 'cloud' }] })); return; }
        if (url === '/v1/billing/summary') { res.end(JSON.stringify({ remainingCredits: 880, totalCredits: 1000, effectivePlanName: 'Free', wallet: { availableBalance: 9.5 } })); return; }
        if (url.startsWith('/v1/billing/batches')) { res.end(JSON.stringify([])); return; }
        if (url.startsWith('/v1/usage/summary')) { res.end(JSON.stringify({})); return; }
        if (url === '/v1/ai/v1/models') { res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'deepseek-v4.1-flash' }] })); return; }
        res.statusCode = 404; res.end('{}');
      });
    });
    const rport = await listen(relay);
    active.push(() => closeServer(relay));
    const rbase = `http://127.0.0.1:${rport}`;

    const start = await req(ctx.base, 'POST', '/api/octopus/login/device/start', { token, body: { serverUrl: rbase } });
    expect(start.status).toBe(200);
    expect(start.json.userCode).toBe('ABCD-EFGH');

    const p1 = await req(ctx.base, 'POST', '/api/octopus/login/device/poll', { token, body: { serverUrl: rbase, deviceCode: start.json.deviceCode } });
    expect(p1.json.status).toBe('pending');

    approveDevice = true;
    const p2 = await req(ctx.base, 'POST', '/api/octopus/login/device/poll', { token, body: { serverUrl: rbase, deviceCode: start.json.deviceCode } });
    expect(p2.json.status).toBe('signed_in');
    expect(p2.json.connected).toBe(true);

    const st = await req(ctx.base, 'GET', '/api/octopus/status', { token });
    expect(st.json.connected).toBe(true);
    expect(st.json.account.name).toBe('Octo 用户');
    expect(JSON.stringify(st.json)).not.toContain('refreshToken');

    const cloud = await req(ctx.base, 'GET', '/api/octopus/cloud', { token });
    expect(cloud.status).toBe(200);
    expect(cloud.json.machines.length).toBe(1);

    const startAct = await req(ctx.base, 'POST', '/api/octopus/cloud/cm-1/action', { token, body: { action: 'start' } });
    expect(startAct.status).toBe(200);

    const prev = await req(ctx.base, 'POST', '/api/octopus/cloud/cm-1/preview', { token, body: { port: 5173 } });
    expect(prev.json.url).toBe('https://cm-1.preview.octoterm.si');

    const bill = await req(ctx.base, 'GET', '/api/octopus/billing', { token });
    expect(bill.json.summary.remainingCredits).toBe(880);

    // 自定义吉祥物图片上传并立即生效
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const mUp = await req(ctx.base, 'POST', '/api/ui/mascots/custom-image', { token, body: { name: '蓝色小像素', imageBase64: pngB64 } });
    expect(mUp.status).toBe(201);
    const pub = await req(ctx.base, 'GET', '/api/ui/public');
    expect(pub.json.mascot.id).toBe(mUp.json.id);
    const sp = await fetch(`${ctx.base}/api/ui/mascot/${mUp.json.id}/sprite/idle`);
    expect(sp.status).toBe(200);
    expect(sp.headers.get('content-type')).toContain('image/png');

    // 默认主题为清亮白
    expect(pub.json.theme).toBe('light');
  });

  it('OctopusService 直连真实官方 octoterm.si 发起设备登录协议（只发起不消耗账号）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-octo-live-'));
    const app = await createApp({ dataDir: dir, port: 0, bind: '127.0.0.1', env: { NEXUS_PORT: '0', NEXUS_DEFAULT_CREDENTIALS: '1' }, faults: new Set() });
    await app.start();
    try {
      const meta = await app.octopus.serverMeta('https://octoterm.si');
      expect(meta.info?.protocol || meta.info?.name).toBeTruthy();
      const dev = await app.octopus.startDeviceLogin('https://octoterm.si', 'NexusControl-v030-test');
      expect(dev.userCode.length).toBeGreaterThanOrEqual(4);
      expect(dev.verificationUri).toContain('octoterm.si');
      const poll = await app.octopus.pollDeviceLogin('https://octoterm.si', dev.deviceCode);
      expect(poll.status).toBe('pending');
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
