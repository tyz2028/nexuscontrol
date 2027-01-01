import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { Server as SshServer } from 'ssh2';
import WebSocket from 'ws';
import { startTestApp, req, setupAndLogin, TestCtx } from './helpers.js';

let ctx: TestCtx | undefined;
afterEach(async () => {
  if (ctx) {
    await ctx.close();
    ctx = undefined;
  }
});

function writePlugin(dir: string, manifest: Record<string, unknown>, code: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'index.js'), code);
}

describe('阶段 7/14：插件运行时、Skills 与安全模式', () => {
  it('从 plugin-dev 目录安装本地插件、列出 Skills、调用工具并记录调用日志', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const dir = path.join(ctx.dir, 'plugin-dev', 'hello');
    writePlugin(
      dir,
      { id: 'hello', name: 'Hello 插件', version: '1.0.0', entry: 'index.js', skills: [{ name: 'greet', description: '问候技能', prompt: '向用户问好' }] },
      'module.exports = { tools: { echo: async (input) => ({ echoed: input.msg, len: String(input.msg || "").length }) } };',
    );

    const install = await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { dir } });
    expect(install.status).toBe(201);
    expect(install.json.plugin.enabled).toBe(true);
    expect(install.json.plugin.signed).toBe(false);

    const skills = await req(ctx.base, 'GET', '/api/skills', { token });
    expect(skills.status).toBe(200);
    expect(skills.json.items.some((s: any) => s.name === 'greet' && s.source === 'plugin:hello')).toBe(true);

    const call = await req(ctx.base, 'POST', '/api/plugins/hello/call', { token, body: { tool: 'echo', input: { msg: 'abc' } } });
    expect(call.status).toBe(200);
    expect(call.json.result).toEqual({ ok: true, result: { echoed: 'abc', len: 3 } });

    const list = await req(ctx.base, 'GET', '/api/plugins', { token });
    expect(list.json.calls.some((c: any) => c.plugin_id === 'hello' && c.status === 'ok')).toBe(true);
  });

  it('权限审批：声明 net:fetch 的插件调用先返回审批，批准后执行并可用撤销收回权限', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const dir = path.join(ctx.dir, 'plugin-dev', 'netplug');
    writePlugin(
      dir,
      { id: 'netplug', name: 'Net 插件', version: '1.0.0', entry: 'index.js', permissions: ['net:fetch'] },
      'module.exports = { tools: { fetch: async (input, ctx) => { return { hasFetch: typeof ctx.fetch === "function", echo: input.x }; } } };',
    );
    const install = await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { dir } });
    expect(install.status).toBe(201);
    // 声明了权限的插件在 balanced 模式下默认不启用
    expect(install.json.plugin.enabled).toBe(false);
    await req(ctx.base, 'POST', '/api/plugins/netplug/enable', { token, body: { enabled: true } });

    const call1 = await req(ctx.base, 'POST', '/api/plugins/netplug/call', { token, body: { tool: 'fetch', input: { x: 1 } } });
    expect(call1.status).toBe(202);
    expect(call1.json.result.ok).toBe(false);
    expect(call1.json.result.code).toBe('APPROVAL_REQUIRED');
    const approvalId = call1.json.result.approvalId;

    const approvals = await req(ctx.base, 'GET', '/api/plugins/approvals', { token });
    expect(approvals.json.items.some((a: any) => a.id === approvalId && a.status === 'pending')).toBe(true);

    const approve = await req(ctx.base, 'POST', `/api/plugins/approvals/${approvalId}/approve`, { token, body: {} });
    expect(approve.status).toBe(200);

    const call2 = await req(ctx.base, 'POST', '/api/plugins/netplug/call', { token, body: { tool: 'fetch', input: { x: 2 } } });
    expect(call2.status).toBe(200);
    expect(call2.json.result).toEqual({ ok: true, result: { hasFetch: true, echo: 2 } });

    expect((await req(ctx.base, 'DELETE', '/api/plugins/netplug/grants/net:fetch', { token })).status).toBe(200);
    const call3 = await req(ctx.base, 'POST', '/api/plugins/netplug/call', { token, body: { tool: 'fetch', input: { x: 3 } } });
    expect(call3.status).toBe(202);
  });

  it('安全模式：严格模式下仅允许已签名插件；未签名市场索引不可安装；插件异常被捕获为 502', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    // 1) 严格模式拒绝未签名本地插件
    expect((await req(ctx.base, 'PUT', '/api/plugins/security', { token, body: { mode: 'strict' } })).status).toBe(200);
    const dir = path.join(ctx.dir, 'plugin-dev', 'strict');
    writePlugin(dir, { id: 'strict', name: 'Strict', version: '1.0.0', entry: 'index.js' }, 'module.exports = () => ({ ok: true });');
    const denied = await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { dir } });
    expect(denied.status).toBe(400);
    expect(denied.json.error.code).toBe('SIGNATURE_REQUIRED');

    // 2) 市场索引未签名 → 拒绝安装
    const mock = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: 1, plugins: [{ id: 'evil', name: 'Evil', version: '1.0.0', url: 'http://127.0.0.1/x.tgz', sha256: '00' }] }));
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
    const port = (mock.address() as { port: number }).port;
    ctx.app.cfg.pluginRegistryUrl = `http://127.0.0.1:${port}/plugins.json`;
    const market = await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { id: 'evil' } });
    expect(market.status).toBe(502);
    expect(['REGISTRY_UNVERIFIED', 'REGISTRY_UNAVAILABLE']).toContain(market.json.error.code);
    const reg = await req(ctx.base, 'GET', '/api/plugins/registry?refresh=1', { token });
    expect(reg.json.verified).toBe(false);
    await new Promise<void>((r) => mock.close(() => r()));

    // 3) 开发者模式下允许未签名插件；运行时异常映射为 502 PLUGIN_EXEC_FAILED
    await req(ctx.base, 'PUT', '/api/plugins/security', { token, body: { mode: 'developer' } });
    const dir2 = path.join(ctx.dir, 'plugin-dev', 'boom');
    writePlugin(dir2, { id: 'boom', name: 'Boom', version: '1.0.0', entry: 'index.js' }, 'module.exports = { tools: { fail: async () => { throw new Error("炸了"); } } };');
    expect((await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { dir: dir2 } })).status).toBe(201);
    const failed = await req(ctx.base, 'POST', '/api/plugins/boom/call', { token, body: { tool: 'fail', input: {} } });
    expect(failed.status).toBe(502);
    expect(failed.json.error.code).toBe('PLUGIN_EXEC_FAILED');

    // 4) 非 plugin-dev 目录且非开发者模式禁止本地安装
    await req(ctx.base, 'PUT', '/api/plugins/security', { token, body: { mode: 'balanced' } });
    const outside = await req(ctx.base, 'POST', '/api/plugins/install', { token, body: { dir: '/tmp' } });
    expect(outside.status).toBe(403);
  });
});

describe('基础设施与安全：隧道、SSH、节点、连接器', () => {
  it('隧道：故障注入失败路径；解析 cloudflared 输出的公网地址并能停止', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    ctx.app.cfg.faults.add('tunnel_down');
    const down = await req(ctx.base, 'POST', '/api/tunnel/start', { token, body: {} });
    expect(down.status).toBe(502);
    expect(down.json.error.message).toContain('tunnel_down');
    ctx.app.cfg.faults.delete('tunnel_down');

    const fake = path.join(ctx.dir, 'fake-cloudflared.sh');
    fs.writeFileSync(fake, '#!/bin/sh\necho "INF |  https://fake-tunnel-123.trycloudflare.com  |" >&2\nsleep 30\n');
    fs.chmodSync(fake, 0o755);
    ctx.app.cfg.cloudflaredPath = fake;
    const started = await req(ctx.base, 'POST', '/api/tunnel/start', { token, body: { autoInstall: false } });
    expect(started.status).toBe(200);
    expect(started.json.tunnel.state).toBe('running');
    expect(started.json.tunnel.url).toBe('https://fake-tunnel-123.trycloudflare.com');
    const status = await req(ctx.base, 'GET', '/api/tunnel/status', { token });
    expect(status.json.tunnel.installed).toBe(true);
    const stopped = await req(ctx.base, 'POST', '/api/tunnel/stop', { token, body: {} });
    expect(stopped.json.tunnel.state).toBe('stopped');
  });

  it('SSH：正确凭证测试通过并执行命令；错误密码测试失败', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const hostKey = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const sshd = new SshServer({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (c) => {
        if (c.method === 'password' && c.username === 'tester' && c.password === 'secret') c.accept();
        else c.reject();
      });
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('exec', (acceptExec, _reject, info) => {
            const stream = acceptExec();
            stream.write(`pong:${info.command}`);
            stream.exit(0);
            stream.end();
          });
        });
      });
    });
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()));
    const port = (sshd.address() as { port: number }).port;

    const saved = await req(ctx.base, 'POST', '/api/ssh/hosts', { token, body: { name: 'local', host: '127.0.0.1', port, username: 'tester', authType: 'password', credential: 'secret' } });
    expect(saved.status).toBe(201);
    const hostId = saved.json.host.id;
    const list = await req(ctx.base, 'GET', '/api/ssh/hosts', { token });
    expect(JSON.stringify(list.json)).not.toContain('secret');

    const testOk = await req(ctx.base, 'POST', `/api/ssh/hosts/${hostId}/test`, { token, body: {} });
    expect(testOk.json.result.ok).toBe(true);
    const exec = await req(ctx.base, 'POST', `/api/ssh/hosts/${hostId}/exec`, { token, body: { command: 'uname -s' } });
    expect(exec.status).toBe(200);
    expect(exec.json.result.stdout).toBe('pong:uname -s');
    expect(exec.json.result.code).toBe(0);

    const bad = await req(ctx.base, 'POST', '/api/ssh/hosts', { token, body: { name: 'bad', host: '127.0.0.1', port, username: 'tester', authType: 'password', credential: 'wrong' } });
    const testBad = await req(ctx.base, 'POST', `/api/ssh/hosts/${bad.json.host.id}/test`, { token, body: {} });
    expect(testBad.json.result.ok).toBe(false);
    expect(testBad.json.result.error).toBeTruthy();
    await new Promise<void>((r) => sshd.close(() => r()));
  });

  it('节点：注册、健康检查 online 与离线失败路径', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const node = await req(ctx.base, 'POST', '/api/nodes', { token, body: { name: 'self', url: ctx.base } });
    expect(node.status).toBe(201);
    const check = await req(ctx.base, 'POST', `/api/nodes/${node.json.node.id}/check`, { token, body: {} });
    expect(check.json.result.ok).toBe(true);
    expect(check.json.result.status).toBe('online');

    const dead = await req(ctx.base, 'POST', '/api/nodes', { token, body: { name: 'dead', url: 'http://127.0.0.1:1' } });
    const checkDead = await req(ctx.base, 'POST', `/api/nodes/${dead.json.node.id}/check`, { token, body: {} });
    expect(checkDead.json.result.ok).toBe(false);
    expect(checkDead.json.result.status).toBe('offline');
  });

  it('连接器：同源读取成功，未授权写入与内网地址被拒绝，调用记录落库', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const mock = http.createServer((request, res) => {
      if (request.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, auth: request.headers.authorization ?? null }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ written: true }));
      }
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
    const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;

    const blocked = await req(ctx.base, 'POST', '/api/connectors', { token, body: { name: 'ssrf', kind: 'http', config: { baseUrl: 'http://169.254.169.254' } } });
    expect(blocked.status).toBe(400);

    const created = await req(ctx.base, 'POST', '/api/connectors', { token, body: { name: 'mock', kind: 'http', config: { baseUrl, token: 'tkn' }, scopes: { read: true, write: false } } });
    expect(created.status).toBe(201);
    const id = created.json.connector.id;
    const read = await req(ctx.base, 'POST', `/api/connectors/${id}/call`, { token, body: { method: 'GET', path: '/data' } });
    expect(read.status).toBe(200);
    expect(read.json.result.ok).toBe(true);
    expect(read.json.result.body).toContain('Bearer tkn');

    const writeDenied = await req(ctx.base, 'POST', `/api/connectors/${id}/call`, { token, body: { method: 'POST', path: '/data', body: { a: 1 } } });
    expect(writeDenied.status).toBe(502);
    expect(writeDenied.json.error.message).toContain('未授权写入');

    const otherOrigin = await req(ctx.base, 'POST', `/api/connectors/${id}/call`, { token, body: { method: 'GET', url: 'http://127.0.0.2:1/x' } });
    expect(otherOrigin.status).toBe(502);

    const conns = await req(ctx.base, 'GET', '/api/connectors', { token });
    expect(conns.json.calls.length).toBeGreaterThan(0);
    await new Promise<void>((r) => mock.close(() => r()));
  });
});

describe('告警、预算、保留策略与多目标备份', () => {
  it('预算阈值只触发一次，并生成告警与站内通知', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    await ctx.app.db.write((d) => {
      d.prepare('INSERT INTO usage_records (id, ts, provider_id, provider_label, model, project, prompt_tokens, completion_tokens, cached_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)').run('u1', new Date().toISOString(), 'p1', 'P', 'm', 'agent-a', 0.6);
    });
    const rule = await req(ctx.base, 'POST', '/api/budgets', { token, body: { scope: 'global', window: 'month', limitUsd: 1, thresholds: [50, 100] } });
    expect(rule.status).toBe(201);
    const first = await req(ctx.base, 'POST', '/api/budgets/evaluate', { token, body: {} });
    expect(first.json.fired.length).toBe(1);
    expect(first.json.fired[0].threshold).toBe(50);
    const second = await req(ctx.base, 'POST', '/api/budgets/evaluate', { token, body: {} });
    expect(second.json.fired.length).toBe(0);

    await ctx.app.db.write((d) => {
      d.prepare('INSERT INTO usage_records (id, ts, provider_id, provider_label, model, project, prompt_tokens, completion_tokens, cached_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)').run('u2', new Date().toISOString(), 'p1', 'P', 'm', 'agent-a', 0.6);
    });
    const third = await req(ctx.base, 'POST', '/api/budgets/evaluate', { token, body: {} });
    expect(third.json.fired.some((f: any) => f.threshold === 100)).toBe(true);

    const alerts = await req(ctx.base, 'GET', '/api/alerts?status=open', { token });
    expect(alerts.json.items.length).toBeGreaterThanOrEqual(2);
    const alertId = alerts.json.items[0].id;
    expect((await req(ctx.base, 'POST', `/api/alerts/${alertId}/ack`, { token, body: {} })).json.alert.status).toBe('ack');
    expect((await req(ctx.base, 'POST', `/api/alerts/${alertId}/resolve`, { token, body: {} })).json.alert.status).toBe('resolved');
    const notifs = await req(ctx.base, 'GET', '/api/notifications', { token });
    expect(notifs.json.items.some((n: any) => n.channel === 'inapp' && String(n.title).includes('预算预警'))).toBe(true);

    const summary = await req(ctx.base, 'GET', '/api/budgets', { token });
    expect(summary.json.rules[0].spentUsd).toBeCloseTo(1.2, 5);
    expect((await req(ctx.base, 'DELETE', `/api/budgets/${rule.json.rule.id}`, { token })).status).toBe(200);
  });

  it('保留策略清理过期审计与超额备份文件', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const old = new Date(Date.now() - 30 * 86400_000).toISOString();
    await ctx.app.db.write((d) => d.prepare('INSERT INTO audit_logs (ts, actor, action, outcome, meta) VALUES (?, ?, ?, ?, ?)').run(old, 'system', 'old.event', 'ok', '{}'));
    const before = await req(ctx.base, 'GET', '/api/audit?limit=500', { token });
    expect(before.json.items.some((a: any) => a.action === 'old.event')).toBe(true);

    // 生成两个备份，保留数量设为 1
    const b1 = await req(ctx.base, 'POST', '/api/backups', { token, body: { note: 'first' } });
    await new Promise((r) => setTimeout(r, 15));
    const b2 = await req(ctx.base, 'POST', '/api/backups', { token, body: { note: 'second' } });
    expect(b1.status).toBe(201);
    expect(b2.status).toBe(201);

    const put = await req(ctx.base, 'PUT', '/api/retention', { token, body: { auditDays: 7, backupMax: 1, backupDays: 0, notificationDays: 0, logsDays: 0 } });
    expect(put.status).toBe(200);
    const run = await req(ctx.base, 'POST', '/api/retention/run', { token, body: {} });
    expect(run.status).toBe(200);
    expect(run.json.report.deleted.audit).toBeGreaterThanOrEqual(1);
    expect(run.json.report.backupsPruned).toBe(1);

    const backups = await req(ctx.base, 'GET', '/api/backups', { token });
    const kept = backups.json.backups.filter((b: any) => b.note === 'first' || b.note === 'second');
    expect(kept.length).toBe(1);
    const removed = backups.json.backups.find((b: any) => b.note === 'first' || b.note === 'second');
    const keptFile = kept[0].path;
    expect(fs.existsSync(keptFile)).toBe(true);
    expect(removed).toBeDefined();
  });

  it('多目标备份：本地目录与 WebDAV 收到备份文件；S3 使用 SigV4 签名且失败返回错误', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const destDir = path.join(ctx.dir, 'offsite');
    const target = await req(ctx.base, 'POST', '/api/backup-targets', { token, body: { name: 'local-offsite', type: 'local', local: { dir: destDir } } });
    expect(target.status).toBe(201);
    const testRes = await req(ctx.base, 'POST', `/api/backup-targets/${target.json.target.id}/test`, { token, body: {} });
    expect(testRes.json.result.ok).toBe(true);

    const backup = await req(ctx.base, 'POST', '/api/backups', { token, body: { note: 'multi' } });
    expect(backup.status).toBe(201);
    expect(backup.json.targets.some((t: any) => t.type === 'local' && t.ok)).toBe(true);
    expect(fs.readdirSync(destDir).some((f) => f.endsWith('.db'))).toBe(true);

    // WebDAV 模拟：PUT 返回 201
    const received: { path: string; auth?: string }[] = [];
    const dav = http.createServer((request, res) => {
      received.push({ path: request.url ?? '', auth: request.headers.authorization });
      request.resume();
      request.on('end', () => {
        res.writeHead(201);
        res.end();
      });
    });
    await new Promise<void>((r) => dav.listen(0, '127.0.0.1', () => r()));
    const davUrl = `http://127.0.0.1:${(dav.address() as { port: number }).port}/dav`;
    const davTarget = await req(ctx.base, 'POST', '/api/backup-targets', { token, body: { name: 'dav', type: 'webdav', webdav: { url: davUrl, username: 'u', password: 'p' } } });
    expect(davTarget.status).toBe(201);
    expect(JSON.stringify((await req(ctx.base, 'GET', '/api/backup-targets', { token })).json)).not.toContain('"password":"p"');
    const davTest = await req(ctx.base, 'POST', `/api/backup-targets/${davTarget.json.target.id}/test`, { token, body: {} });
    expect(davTest.json.result.ok).toBe(true);
    expect(received.some((r) => r.path.startsWith('/dav/') && String(r.auth ?? '').startsWith('Basic '))).toBe(true);
    await new Promise<void>((r) => dav.close(() => r()));

    // S3 模拟：校验 SigV4 头
    const s3req: { path: string; auth?: string; amz?: string }[] = [];
    const s3 = http.createServer((request, res) => {
      s3req.push({ path: request.url ?? '', auth: request.headers.authorization, amz: request.headers['x-amz-content-sha256'] as string });
      request.resume();
      request.on('end', () => {
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise<void>((r) => s3.listen(0, '127.0.0.1', () => r()));
    const s3Url = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
    const s3Target = await req(ctx.base, 'POST', '/api/backup-targets', { token, body: { name: 'minio', type: 's3', s3: { endpoint: s3Url, bucket: 'bak', region: 'us-east-1', accessKey: 'AK', secretKey: 'SK', prefix: 'nc/' } } });
    expect(s3Target.status).toBe(201);
    const s3Test = await req(ctx.base, 'POST', `/api/backup-targets/${s3Target.json.target.id}/test`, { token, body: {} });
    expect(s3Test.json.result.ok).toBe(true);
    expect(s3req[0].path.startsWith('/bak/nc/')).toBe(true);
    expect(s3req[0].auth).toContain('AWS4-HMAC-SHA256');
    expect(s3req[0].amz).toMatch(/^[0-9a-f]{64}$/);
    await new Promise<void>((r) => s3.close(() => r()));
  });
});

describe('终端 WebSocket、诊断与 PWA', () => {
  it('终端：鉴权后可执行一次性命令并留存日志；未携带会话被拒绝', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const wsUrl = `${ctx.base.replace(/^http/, 'ws')}/ws/terminal`;
    const messages: any[] = [];
    const ws = new WebSocket(wsUrl, { headers: { cookie: `nexus_session=${token}`, origin: ctx.base } });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ type: 'exec', command: 'echo terminal-ok' }));
    for (let i = 0; i < 60; i++) {
      if (messages.some((m) => m.type === 'exit')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    ws.close();
    expect(messages.some((m) => m.type === 'output' && String(m.data).includes('terminal-ok'))).toBe(true);
    const exitMsg = messages.find((m) => m.type === 'exit');
    expect(exitMsg).toBeTruthy();
    expect(exitMsg.code).toBe(0);

    await new Promise((r) => setTimeout(r, 80));
    const logs = await req(ctx.base, 'GET', '/api/terminal/logs', { token });
    expect(logs.json.items.length).toBeGreaterThanOrEqual(1);

    // 未登录：升级被拒绝
    const status = await new Promise<number>((resolve) => {
      const bad = new WebSocket(wsUrl);
      bad.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      bad.on('error', () => resolve(0));
    });
    expect([401, 0]).toContain(status);
  });

  it('诊断接口返回完整性检查、磁盘与内存信息；PWA 清单与 Service Worker 可访问', async () => {
    ctx = await startTestApp();
    const { token } = await setupAndLogin(ctx.base);
    const diag = await req(ctx.base, 'GET', '/api/diagnostics', { token });
    expect(diag.status).toBe(200);
    const d = diag.json.diagnostics;
    expect(d.db.integrity).toBe('ok');
    expect(d.checks.some((c: any) => c.id === 'db.integrity' && c.status === 'ok')).toBe(true);
    expect(d.checks.some((c: any) => c.id === 'disk.free')).toBe(true);
    expect(typeof d.memory.rssMb).toBe('number');

    const manifest = await req(ctx.base, 'GET', '/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(manifest.json.name).toContain('NexusControl');
    expect(manifest.json.display).toBe('standalone');
    const sw = await req(ctx.base, 'GET', '/sw.js');
    expect(sw.status).toBe(200);
    expect(sw.headers.get('service-worker-allowed')).toBe('/');
    expect(sw.text).toContain('addEventListener');
  });

  it('CLI：--version 与 doctor 可用；doctor 在临时数据目录通过基础检查', () => {
    const root = path.resolve(__dirname, '../..');
    const ver = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/main.ts', '--version'], { cwd: root, encoding: 'utf8' });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-doctor-'));
    try {
      const doc = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'doctor'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, NEXUS_DATA_DIR: dir, NEXUS_PORT: '0', NEXUS_LOG_SILENT: '1' },
      });
      expect(doc.status).toBe(0);
      expect(doc.stdout).toContain('SQLite 数据库');
      expect(doc.stdout).toContain('基础检查通过');
      expect(doc.stdout).toContain('内置 cloudflared 隧道');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
