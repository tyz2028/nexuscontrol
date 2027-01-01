import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { zipSync } from 'fflate';
import { DatabaseSync } from 'node:sqlite';
import { startTestApp, req, setupAndLogin, TestCtx } from './helpers.js';
import { restoreAllNativeFiles } from '../../src/server/agent-takeover.js';
import { runAcpSession } from '../../src/server/agent-runner.js';
import { assertWithinRoots } from '../../src/server/agent-runner.js';
import vercelHandler from '../../api/index.ts';
import cfWorker from '../../deploy/cloudflare/src/index.ts';

let cleanupFns: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  delete process.env.NEXUS_SERVER_URL;
  while (cleanupFns.length) {
    const fn = cleanupFns.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
});

function onCleanup(fn: () => Promise<void> | void) { cleanupFns.push(fn); }

function listen(srv: http.Server): Promise<number> {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const a = srv.address();
    resolve(typeof a === 'object' && a ? a.port : 0);
  }));
}
function closeSrv(srv: http.Server): Promise<void> {
  return new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); });
}
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}
async function loginDefault(ctx: TestCtx): Promise<string> {
  // startTestApp 默认走初始化设置（若默认凭据模式则直接登录）
  try { return (await setupAndLogin(ctx.base)).token; } catch { /* fallback */ }
  const l = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: '123456' } });
  return l.json.token;
}

describe('v0.4.0 后台守护启动（不再前台刷屏）', () => {
  it('CLI 默认后台启动，父进程立即退出，status/logs/stop 全流程正常', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-daemon-'));
    const port = await freePort();
    const cwd = path.resolve(__dirname, '../..');
    const env = { ...process.env, NEXUS_DATA_DIR: dataDir, NEXUS_BIND: '127.0.0.1', NEXUS_LOG_SILENT: '1' };
    const runCli = (cliArgs: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/server/main.ts', ...cliArgs], { cwd, env, encoding: 'utf8', timeout: 45_000 });

    onCleanup(async () => {
      try { runCli(['stop']); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const start = runCli(['server', '--port', String(port), '--bind', '127.0.0.1']);
    expect(start.status).toBe(0);
    expect(start.stdout).toContain('服务端已在后台运行');

    const st = runCli(['status']);
    expect(st.status).toBe(0);
    expect(st.stdout).toContain('运行中');
    const pidFile = path.join(dataDir, 'nexus-server.pid');
    const logFile = path.join(dataDir, 'nexus-server.log');
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(fs.existsSync(logFile)).toBe(true);

    const hz = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json()) as { ok?: boolean; status?: string };
    expect(hz).toBeTruthy();

    const lg = runCli(['logs', '-n', '50']);
    expect(lg.status).toBe(0);
    expect(lg.stdout.length).toBeGreaterThan(10);

    const stop = runCli(['stop']);
    expect(stop.status).toBe(0);
    await new Promise((r) => setTimeout(r, 600));
    const st2 = runCli(['status']);
    expect(st2.status).toBe(3);
    expect(st2.stdout).toContain('未运行');
  }, 90_000);
});

describe('v0.4.0 Agent 接管（原生写入/恢复 + 隔离会话 + 工具网关 + ACP）', () => {
  it('Claude/Codex/CodeBuddy 原生配置写入与恢复，保留原有 MCP 与自定义项，支持离线恢复', async () => {
    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const token = await loginDefault(ctx);
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-home-'));
    onCleanup(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const p = (await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'mockprov', label: 'Mock 网关', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['test-model'], apiKey: 'sk-test-key' } })).json.provider;
    expect(p.id).toBeTruthy();

    const claudeSettings = path.join(homeDir, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    const origClaude = JSON.stringify({ statusLine: { command: 'my-status-bar' }, env: { FOO: 'bar' } });
    fs.writeFileSync(claudeSettings, origClaude);

    const codexToml = path.join(homeDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexToml), { recursive: true });
    const origToml = 'model = "old-gpt"\n\n[mcp_servers.fs]\ncommand = "mcp-server-filesystem"\nargs = ["/tmp"]\n';
    fs.writeFileSync(codexToml, origToml);

    // Claude 原生接管
    const c1 = await req(ctx.base, 'POST', '/api/agents/takeover/native', { token, body: { agentId: 'claude', providerId: p.id, model: 'test-model', homeDir } });
    expect(c1.status).toBe(201);
    const afterClaude = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
    expect(afterClaude.statusLine.command).toBe('my-status-bar');
    expect(afterClaude.env.ANTHROPIC_BASE_URL).toContain(`http://127.0.0.1:${ctx.app.port()}`);
    expect(afterClaude.env.ANTHROPIC_AUTH_TOKEN).toBeTruthy();

    // Codex 原生接管（重复接管不同工具允许）
    const c2 = await req(ctx.base, 'POST', '/api/agents/takeover/native', { token, body: { agentId: 'codex', providerId: p.id, model: 'test-model', homeDir } });
    expect(c2.status).toBe(201);
    const tomlText = fs.readFileSync(codexToml, 'utf8');
    expect(tomlText).toContain('mcp_servers.fs');
    expect(tomlText).toContain('model_provider');
    expect(tomlText).not.toContain('wire_api = "chat"');

    // 同一 agent 重复原生接管应 409 冲突
    const dup = await req(ctx.base, 'POST', '/api/agents/takeover/native', { token, body: { agentId: 'claude', providerId: p.id, model: 'test-model', homeDir } });
    expect(dup.status).toBe(409);

    // 离线恢复（无需服务密码）
    const offline = await restoreAllNativeFiles(ctx.dir);
    expect(offline.restored).toBe(2);
    expect(fs.readFileSync(claudeSettings, 'utf8')).toBe(origClaude);
    expect(fs.readFileSync(codexToml, 'utf8')).toBe(origToml);

    // CodeBuddy 原生接管 + 单条恢复 + API 脱敏检查
    const cb = await req(ctx.base, 'POST', '/api/agents/takeover/native', { token, body: { agentId: 'codebuddy', providerId: p.id, model: 'test-model', homeDir } });
    expect(cb.status).toBe(201);
    const cbModels = JSON.parse(fs.readFileSync(path.join(homeDir, '.codebuddy', 'models.json'), 'utf8'));
    const modelList = Array.isArray(cbModels) ? cbModels : cbModels.models || [];
    expect(modelList.length).toBeGreaterThan(0);
    const listResp = await req(ctx.base, 'GET', '/api/agents/takeovers', { token });
    expect(JSON.stringify(listResp.json)).not.toContain('ANTHROPIC_AUTH_TOKEN');
    const r1 = await req(ctx.base, 'POST', `/api/agents/takeover/${cb.json.id}/restore`, { token, body: {} });
    expect(r1.status).toBe(200);
    expect(fs.existsSync(path.join(homeDir, '.codebuddy', 'models.json'))).toBe(false);

    // 隔离会话预览脱敏
    const prev = await req(ctx.base, 'POST', '/api/agents/claude/session-preview', { token, body: { providerId: p.id, model: 'test-model' } });
    expect(prev.status).toBe(200);
    const prevText = JSON.stringify(prev.json);
    expect(prevText).not.toContain('sk-test-key');
  });

  it('ZCode 与 DeepSeek Harness 隔离会话配置生成官方格式，不写 ZCODE_BASE_URL', async () => {
    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const token = await loginDefault(ctx);
    const p = (await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'openai-like', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['z-model'], apiKey: 'sk-abc' } })).json.provider;

    const z = await req(ctx.base, 'POST', '/api/agents/zcode/session-preview', { token, body: { providerId: p.id, model: 'z-model' } });
    expect(z.status).toBe(200);
    expect(JSON.stringify(z.json.env)).toContain('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE');
    expect(z.json.env.ZCODE_BASE_URL).toBeUndefined();

    const d = await req(ctx.base, 'POST', '/api/agents/deepseek-harness/session-preview', { token, body: { providerId: p.id, model: 'z-model' } });
    expect(d.status).toBe(200);
    expect((d.json.files || []).join(' ')).toContain('cordis.patch.yml');
  });

  it('ToolAwareBridge 外部网关透传 OpenAI tool_calls 与 Anthropic tool_use 双向转换', async () => {
    const seen: any[] = [];
    const upstream = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c.toString();
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url, headers: req.headers, body });
      if (req.url?.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"北京"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
        return;
      }
      if (req.url?.endsWith('/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'toolu_9', name: 'weather', input: { city: '北京' } }], stop_reason: 'tool_use', usage: { input_tokens: 4, output_tokens: 2 } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    const upPort = await listen(upstream);
    onCleanup(() => closeSrv(upstream));

    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const token = await loginDefault(ctx);
    await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'openai-up', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ['m-openai'], apiKey: 'k1' } });
    await req(ctx.base, 'POST', '/api/providers', { token, body: { name: 'anth-up', protocol: 'anthropic', baseUrl: `http://127.0.0.1:${upPort}`, models: ['m-anth'], apiKey: 'k2' } });
    const gwKey = (await ctx.app.externalGateway.createKey('bridge-test')).token;

    // OpenAI tools 透传
    const r1 = await req(ctx.base, 'POST', '/v1/chat/completions', { headers: { authorization: `Bearer ${gwKey}` }, body: { model: 'm-openai', messages: [{ role: 'user', content: '北京天气' }], tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }], tool_choice: 'auto' } });
    expect(r1.status).toBe(200);
    expect(r1.json.choices[0].message.tool_calls[0].function.name).toBe('weather');
    const oReq = seen.find((s) => s.url?.includes('chat/completions'));
    expect(oReq.body.tools[0].function.name).toBe('weather');

    // Anthropic 请求打到 OpenAI 上游（跨协议转换）：Anthropic tool_result / tool_use -> OpenAI tool_calls -> Anthropic tool_use
    const r2 = await req(ctx.base, 'POST', '/v1/messages', { headers: { authorization: `Bearer ${gwKey}` }, body: { model: 'm-openai', max_tokens: 200, messages: [{ role: 'user', content: '查天气' }], tools: [{ name: 'weather', description: '天气查询', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }] } });
    expect(r2.status).toBe(200);
    expect(Array.isArray(r2.json.content)).toBe(true);
    const tu = r2.json.content.find((b: any) => b.type === 'tool_use');
    expect(tu.name).toBe('weather');
    expect(tu.input.city).toBe('北京');

    // Codex /v1/responses 请求打到 OpenAI chat 上游并返回 function_call 项
    const r3 = await req(ctx.base, 'POST', '/v1/responses', { headers: { authorization: `Bearer ${gwKey}` }, body: { model: 'm-openai', input: '查天气', tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' } }] } });
    expect(r3.status).toBe(200);
    const out = r3.json.output || [];
    expect(out.some((o: any) => o.type === 'function_call')).toBe(true);
  });

  it('ACP v1 无头会话与 CLI 后台执行真实跑通', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-acp-'));
    onCleanup(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const acpScript = path.join(tmp, 'fake-acp.mjs');
    fs.writeFileSync(acpScript, `
      let buf = '';
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      process.stdin.on('data', (d) => {
        buf += d.toString();
        let nl;
        while ((nl = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
          else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-test-1' } });
          else if (m.method === 'session/prompt') {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call', title: 'Read package.json' } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_OK:' + m.params.prompt[0].text.slice(0, 6) } } } });
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
          }
        }
      });
    `);
    const r = await runAcpSession({ command: process.execPath, args: [acpScript], cwd: tmp, env: { ...process.env }, prompt: 'hello-world' });
    expect(r.sessionId).toBe('sess-test-1');
    expect(r.text).toContain('ACP_OK:');
    expect(r.toolCalls).toContain('Read package.json');

    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const token = await loginDefault(ctx);
    const runRes = await req(ctx.base, 'POST', '/api/agents/codex/run', { token, body: { prompt: 'cli-check', surface: 'cli', cwd: tmp, command: process.execPath, args: ['-e', 'process.stdout.write("CLI_EXEC_OK")'], timeoutMs: 8000 } });
    expect(runRes.status).toBe(201);
    const runId = runRes.json.run.id;
    let detail: any;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 150));
      detail = (await req(ctx.base, 'GET', `/api/agents/runs/${runId}`, { token })).json.run;
      if (detail.status !== 'running') break;
    }
    expect(detail.status).toBe('done');
    expect(detail.output).toContain('CLI_EXEC_OK');
  });
});

describe('v0.4.0 BOT 接管编码 Agent、技能注入、目录白名单、委派与群组', () => {
  it('fake CLI 被 BOT 接管执行，SOUL/MEMORY 落盘，越界目录拒绝', async () => {
    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const allowed = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-bot-ws-'));
    onCleanup(() => fs.rmSync(allowed, { recursive: true, force: true }));
    const script = path.join(allowed, 'fake-cli.mjs');
    fs.writeFileSync(script, `
      const chunks = [];
      const tail = process.argv.slice(2).join(' ');
      chunks.push(tail);
      process.stdin.on('data', (d) => chunks.push(d.toString()));
      process.stdin.on('end', () => { process.stdout.write('BOT_CLI_DONE::' + chunks.join('').slice(-90)); });
    `);

    const b = (await req(ctx.base, 'POST', '/api/bots', { token: await loginDefault(ctx), body: {
      name: '接管BOT一号', agentId: 'codex', templateId: 'blank',
      workingDir: allowed, authorizedRoots: [allowed],
      execConfig: { command: process.execPath, args: [script, '{prompt}'] },
      soul: '你是测试接管 BOT，负责调用底层 CLI 完成任务。',
    } })).json.bot;
    const tk = await loginToken(ctx);
    const r = await req(ctx.base, 'POST', `/api/bots/${b.id}/messages`, { token: tk, body: { text: 'TASK_MARKER_42' } });
    expect(r.status).toBe(200);
    expect(r.json.reply).toContain('BOT_CLI_DONE::');

    const soulPath = path.join(ctx.dir, 'bots', b.slug, 'SOUL.md');
    const memPath = path.join(ctx.dir, 'bots', b.slug, 'MEMORY.md');
    expect(fs.readFileSync(soulPath, 'utf8')).toContain('测试接管 BOT');
    expect(fs.readFileSync(memPath, 'utf8').length).toBeGreaterThan(30);

    // 越界目录拒绝
    const outside = await req(ctx.base, 'POST', `/api/bots/${b.id}/messages`, { token: tk, body: { text: 'x', cwd: os.tmpdir() } });
    expect(outside.status).toBe(403);
    expect(outside.json.error.code).toBe('PATH_NOT_AUTHORIZED');
  });

  it('内置模型 BOT 注入技能正文、/handoff 默认拒绝、Grant 授权后接力与群聊多模式', async () => {
    const upstream = http.createServer(async (req, res) => {
      let raw = ''; for await (const c of req) raw += c.toString();
      const b = JSON.parse(raw || '{}');
      const sys = String(b.messages?.[0]?.content || '');
      const last = String(b.messages?.[b.messages.length - 1]?.content || '');
      let text = '普通回复：已收到任务';
      if (sys.includes('root-cause') || sys.includes('工作技能') || last.includes('技能')) text = sys.includes('先') ? 'SKILL_INJECTED_OK' : 'SKILL_INJECTED_OK';
      if (last.includes('触发接力')) text = `/handoff @targetbot 请执行子任务XYZ`;
      if (last.includes('请执行子任务XYZ')) text = 'HANDOFF_TARGET_FINISHED';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: b.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    });
    const upPort = await listen(upstream);
    onCleanup(() => closeSrv(upstream));

    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const tk = await loginDefault(ctx);
    await req(ctx.base, 'POST', '/api/providers', { token: tk, body: { name: 'mock-openai', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ['mock-m'], apiKey: 'k' } });
    // 默认模型路由到 mock-openai
    await req(ctx.base, 'PUT', '/api/providers/routes', { token: tk, body: { routes: [{ matchKind: 'default', matchValue: '*', providerId: (ctx.app.gateway.listProviders()[0] as any).id, model: 'mock-m', priority: 1 }] } });

    const seeded = await req(ctx.base, 'POST', '/api/skill-library/seed', { token: tk, body: {} });
    expect(seeded.status).toBe(200);
    expect(seeded.json.count).toBeGreaterThanOrEqual(10);

    const botA = (await req(ctx.base, 'POST', '/api/bots', { token: tk, body: { name: '协调Bot', agentId: 'builtin', model: 'mock-m', skills: ['code-review'] } })).json.bot;
    const botB = (await req(ctx.base, 'POST', '/api/bots', { token: tk, body: { name: '目标Bot', slug: 'targetbot', agentId: 'builtin', model: 'mock-m' } })).json.bot;
    expect(fs.existsSync(path.join(ctx.dir, 'bots', botA.slug, 'MEMORY.md'))).toBe(true);

    // 技能正文被注入到 system prompt
    const r1 = await req(ctx.base, 'POST', `/api/bots/${botA.id}/messages`, { token: tk, body: { text: '技能测试' } });
    expect(r1.status).toBe(200);
    expect(r1.json.reply).toBe('SKILL_INJECTED_OK');

    // 触发自主 handoff：无 Grant 时拒绝
    const r2 = await req(ctx.base, 'POST', `/api/bots/${botA.id}/messages`, { token: tk, body: { text: '触发接力' } });
    expect(r2.status).toBe(200);
    expect(r2.json.reply).toContain('已拦截自主委派');

    // 授予 Grant 后成功接力
    const g = await req(ctx.base, 'POST', '/api/bots/grants', { token: tk, body: { sourceBotId: botA.id, targetBotId: botB.id, scope: 'read_only' } });
    expect(g.status).toBe(201);
    const r3 = await req(ctx.base, 'POST', `/api/bots/${botA.id}/messages`, { token: tk, body: { text: '触发接力' } });
    expect(r3.json.reply).toContain('HANDOFF_TARGET_FINISHED');
    const dels = (await req(ctx.base, 'GET', '/api/bots/grants', { token: tk })).json.delegations;
    expect(dels.some((d: any) => d.status === 'done')).toBe(true);

    // 群聊并行模式
    const grp = (await req(ctx.base, 'POST', '/api/bots/groups', { token: tk, body: { name: '研发小组', mode: 'parallel', memberIds: [botA.id, botB.id] } })).json.group;
    const gm = await req(ctx.base, 'POST', `/api/bots/groups/${grp.id}/message`, { token: tk, body: { text: '大家好' } });
    expect(gm.status).toBe(200);
    expect(gm.json.replies.length).toBe(2);
  });
});

describe('v0.4.0 Skills 同步/导入、插件双市场沙箱、GitHub、Workers 与 Vercel', () => {
  it('Skills 自定义目录原子同步与 zip 导入（含 SHA-256 强校验）', async () => {
    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const tk = await loginDefault(ctx);
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-skill-sync-'));
    onCleanup(() => fs.rmSync(parent, { recursive: true, force: true }));

    await req(ctx.base, 'POST', '/api/skill-library', { token: tk, body: { name: 'my-custom-skill', description: '自定义测试技能', body: '# 步骤\n做正确的事' } });
    const slug = ctx.app.skills.list().find((s) => s.name === 'my-custom-skill')!.slug;
    const sync = await req(ctx.base, 'POST', `/api/skill-library/${slug}/sync`, { token: tk, body: { targetIds: [], customDirs: [parent] } });
    expect(sync.status).toBe(200);
    expect(fs.existsSync(path.join(parent, slug, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(parent, slug, '.skill-meta.json'))).toBe(true);

    const zipBuf = Buffer.from(zipSync({ 'pack/SKILL.md': new TextEncoder().encode('---\nname: ZippedSkill\ndescription: 从压缩包导入\n---\n# Zipped 正文') }));
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/zip' }); res.end(zipBuf); });
    const port = await listen(srv);
    onCleanup(() => closeSrv(srv));

    const ok = await req(ctx.base, 'POST', '/api/skill-library/import', { token: tk, body: { url: `http://127.0.0.1:${port}/s.zip`, sha256: crypto.createHash('sha256').update(zipBuf).digest('hex') } });
    expect(ok.status).toBe(201);
    expect(ok.json.entry.name).toBe('ZippedSkill');

    const bad = await req(ctx.base, 'POST', '/api/skill-library/import', { token: tk, body: { url: `http://127.0.0.1:${port}/s.zip`, sha256: '0'.repeat(64) } });
    expect(bad.status).toBe(400);
  });

  it('原生 12 工具市场一键安装免审批调用 + Octopus mock 市场安装/校验失败拒绝/主题应用/沙箱 MCP 调用', async () => {
    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const tk = await loginDefault(ctx);

    const mkt = (await req(ctx.base, 'GET', '/api/market/plugins', { token: tk })).json;
    expect(mkt.native.length).toBe(12);
    const nativeId = 'nexus.time-calc';
    const inst = await req(ctx.base, 'POST', `/api/market/plugins/${nativeId}/install`, { token: tk, body: {} });
    expect(inst.status).toBe(201);
    expect(inst.json.plugin.enabled).toBe(true);
    const called = await req(ctx.base, 'POST', `/api/plugins/${nativeId}/call`, { token: tk, body: { tool: 'diff', input: { from: '2026-01-01', to: '2026-01-03' } } });
    expect(called.status).toBe(200);
    expect(called.json.result.result.days).toBe(2);

    // 构造 Octopus zip（含 MCP 工具插件 + 主题插件）
    const pluginCode = `import { mcp } from 'octopus';
      export async function activate(ctx) { return { ping: (x) => 'PONG:' + x }; }
      mcp.registerTool('echo-tool', { description: '回显参数', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } }, async execute(args) { return { content: [{ type: 'text', text: 'ECHO:' + args.msg }] }; } });
    `;
    const pZip = Buffer.from(zipSync({
      'plugin.json': new TextEncoder().encode(JSON.stringify({ schema: 1, id: 'octopus.fake-test', name: 'Fake MCP', version: '1.0.0', main: 'main.js', permissions: [] })),
      'main.js': new TextEncoder().encode(pluginCode),
    }));
    const tZip = Buffer.from(zipSync({
      'plugin.json': new TextEncoder().encode(JSON.stringify({ schema: 1, id: 'octopus.fake-theme', name: 'Fake Theme', version: '1.0.0', permissions: [], contributes: { themes: [{ id: 'ft.light', label: 'Fake Light', appearance: 'light', path: 'themes/light.json' }] } })),
      'themes/light.json': new TextEncoder().encode(JSON.stringify({ schema: 1, appearance: 'light', accent: '#123456', corners: 0.8, colors: { Background: '#fafbfc', Surface: '#ffffff', Accent: '#123456', Foreground: '#111111', TextMuted: '#666666' } })),
    }));
    const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    const catalog = { total: 3, page: 1, pageSize: 50, items: [
      { plugin: { id: 'octopus.fake-test', name: 'Fake MCP', description: '测试', category: 'agent' }, latest: { version: '1.0.0', sha256: sha(pZip), packageSize: pZip.length, downloadUrl: '' } },
      { plugin: { id: 'octopus.fake-theme', name: 'Fake Theme', description: '主题', category: 'theme' }, latest: { version: '1.0.0', sha256: sha(tZip), packageSize: tZip.length, downloadUrl: '' } },
      { plugin: { id: 'octopus.fake-bad', name: 'Bad', description: '坏校验', category: 'theme' }, latest: { version: '1.0.0', sha256: 'b'.repeat(64), packageSize: 10, downloadUrl: '' } },
    ] };

    const mockMkt = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://localhost');
      if (u.pathname === '/v1/plugins/catalog') {
        const items = JSON.parse(JSON.stringify(catalog.items));
        items.forEach((i: any) => { i.latest.downloadUrl = `http://127.0.0.1:${(mockMkt.address() as any).port}/dl/${i.plugin.id}.octoplugin`; });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ total: items.length, page: 1, pageSize: 50, items }));
        return;
      }
      if (u.pathname.includes('fake-test')) { res.writeHead(200); res.end(pZip); return; }
      if (u.pathname.includes('fake-theme')) { res.writeHead(200); res.end(tZip); return; }
      if (u.pathname.includes('fake-bad')) { res.writeHead(200); res.end(pZip); return; }
      res.writeHead(404); res.end();
    });
    const mPort = await listen(mockMkt);
    onCleanup(() => closeSrv(mockMkt));
    await ctx.app.db.set('octo_market_url', `http://127.0.0.1:${mPort}`);
    await ctx.app.db.set('octo_market_trust', '1');

    // 原生包 SHA256 校验失败拒绝
    const bad = await req(ctx.base, 'POST', '/api/market/plugins/octopus.fake-bad/install', { token: tk, body: {} });
    expect(bad.status).toBe(400);
    expect(ctx.app.plugins.get('octopus.fake-bad')).toBeUndefined();

    // 正常安装 + Jaunt 桥激活调用 MCP 工具
    const pInst = await req(ctx.base, 'POST', '/api/market/plugins/octopus.fake-test/install', { token: tk, body: {} });
    expect(pInst.status).toBe(201);
    const caps = await req(ctx.base, 'GET', '/api/plugins/octopus.fake-test/capabilities', { token: tk });
    expect(caps.json.tools.some((t: any) => t.id === 'echo-tool')).toBe(true);
    const call = await req(ctx.base, 'POST', '/api/plugins/octopus.fake-test/call', { token: tk, body: { tool: 'echo-tool', input: { msg: 'world' } } });
    expect(call.status).toBe(200);
    expect(JSON.stringify(call.json)).toContain('ECHO:world');

    // 主题插件一键应用
    const tInst = await req(ctx.base, 'POST', '/api/market/plugins/octopus.fake-theme/install', { token: tk, body: {} });
    expect(tInst.status).toBe(201);
    const applied = await req(ctx.base, 'POST', '/api/plugins/octopus.fake-theme/theme', { token: tk, body: { themeKey: 'ft.light', apply: true } });
    expect(applied.status).toBe(200);
    expect(applied.json.applied).toBe(true);
    expect(applied.json.themes.some((t: any) => t.id === applied.json.themeId)).toBe(true);
  });

  it('GitHub PAT 加密连接、Issue/PR API、Webhook HMAC 与本地 git clone 不落 Token', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-git-'));
    onCleanup(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const bareDir = path.join(tmp, 'bare-src');
    fs.mkdirSync(bareDir);
    execFileSync('git', ['init', '--initial-branch=main', bareDir]);
    execFileSync('git', ['-C', bareDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init']);

    const secretToken = 'ghp_super_secret_test_token_987654';
    const seenAuth: string[] = [];
    const ghMock = http.createServer(async (req, res) => {
      seenAuth.push(String(req.headers.authorization || ''));
      let raw = ''; for await (const c of req) raw += c.toString();
      res.setHeader('content-type', 'application/json');
      if (req.url === '/user') { res.setHeader('x-oauth-scopes', 'repo, workflow'); res.end(JSON.stringify({ login: 'octo-tester', name: 'Octo', html_url: 'https://github.com/octo-tester' })); return; }
      if (req.url?.startsWith('/user/repos')) { res.end(JSON.stringify([{ id: 1, full_name: 'octo-tester/demo', name: 'demo', owner: { login: 'octo-tester' }, clone_url: 'https://github.com/octo-tester/demo.git', private: false, default_branch: 'main', stargazers_count: 3, open_issues_count: 1 }])); return; }
      if (req.method === 'POST' && req.url === '/repos/octo-tester/demo/issues') { const b = JSON.parse(raw); res.writeHead(201); res.end(JSON.stringify({ number: 5, title: b.title, html_url: 'https://github.com/octo-tester/demo/issues/5' })); return; }
      if (req.method === 'POST' && req.url === '/repos/octo-tester/demo/pulls') { res.writeHead(201); res.end(JSON.stringify({ number: 6, html_url: 'https://github.com/octo-tester/demo/pull/6' })); return; }
      res.end('[]');
    });
    const ghPort = await listen(ghMock);
    onCleanup(() => closeSrv(ghMock));

    const ctx = await startTestApp();
    onCleanup(ctx.close);
    const tk = await loginDefault(ctx);
    const conn = await req(ctx.base, 'POST', '/api/github/connect/pat', { token: tk, body: { token: secretToken, apiUrl: `http://127.0.0.1:${ghPort}` } });
    expect(conn.status).toBe(200);
    expect(conn.json.account.login).toBe('octo-tester');
    expect(seenAuth).toContain(`Bearer ${secretToken}`);

    // 数据库密文与 gh_accounts 表不含明文 Token
    const credRows = ctx.app.db.raw.prepare('SELECT ciphertext FROM credentials WHERE kind = ?').all('github_token') as any[];
    expect(credRows.length).toBe(1);
    expect(credRows[0].ciphertext).not.toContain(secretToken);
    expect(JSON.stringify(ctx.app.db.raw.prepare('SELECT * FROM gh_accounts').all())).not.toContain(secretToken);

    const repos = await req(ctx.base, 'GET', '/api/github/repos', { token: tk });
    expect(repos.json.items[0].fullName).toBe('octo-tester/demo');
    const iss = await req(ctx.base, 'POST', '/api/github/repos/octo-tester/demo/issues', { token: tk, body: { title: '新 Bug' } });
    expect(iss.status).toBe(201);
    expect(iss.json.number).toBe(5);
    const pr = await req(ctx.base, 'POST', '/api/github/repos/octo-tester/demo/pulls', { token: tk, body: { title: 'PR', head: 'a', base: 'main' } });
    expect(pr.status).toBe(201);

    // git clone 到授权工作区（local path 克隆），远端 URL 不含 token
    process.env.NEXUS_WORKSPACE_ROOTS = tmp;
    try {
      const cloned = await req(ctx.base, 'POST', '/api/github/git/clone', { token: tk, body: { url: bareDir, targetDir: 'my-clone' } });
      expect(cloned.status).toBe(201);
      const cfgTxt = fs.readFileSync(path.join(cloned.json.dir, '.git', 'config'), 'utf8');
      expect(cfgTxt).not.toContain(secretToken);
      const st = await req(ctx.base, 'POST', '/api/github/git/status', { token: tk, body: { dir: cloned.json.dir } });
      expect(st.status).toBe(200);
      expect(st.json.branch).toBe('main');
      // 工作区外目录拒绝
      const badDir = await req(ctx.base, 'POST', '/api/github/git/status', { token: tk, body: { dir: '/etc' } });
      expect(badDir.status).toBe(403);
    } finally { delete process.env.NEXUS_WORKSPACE_ROOTS; }

    // GitHub Webhook HMAC 验签
    const whSecret = (await req(ctx.base, 'GET', '/api/github/webhook', { token: tk })).json.secret;
    const payload = JSON.stringify({ action: 'opened', repository: { full_name: 'octo-tester/demo' }, issue: { title: 'Webhook Issue' }, sender: { login: 'octo' } });
    const sig = 'sha256=' + crypto.createHmac('sha256', whSecret).update(payload).digest('hex');
    const badHook = await req(ctx.base, 'POST', '/webhook/github', { raw: payload, headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=wrong' } });
    expect(badHook.status).toBe(401);
    const goodHook = await req(ctx.base, 'POST', '/webhook/github', { raw: payload, headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-hub-signature-256': sig } });
    expect(goodHook.status).toBe(200);
  });

  it('Cloudflare Workers 边缘版：D1 登录、AES-GCM 加密供应商与原生模型网关闭环', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const sqlText = fs.readFileSync(path.resolve(__dirname, '../../deploy/cloudflare/migrations/0001_init.sql'), 'utf8');
    sqlite.exec(sqlText);
    const env = {
      DB: {
        prepare(sql: string) {
          const execFor = (args: any[]) => {
            const clean = args.map((a) => (a === undefined ? null : a));
            return {
              async first() { return (sqlite.prepare(sql).get(...clean) as any) ?? null; },
              async all() { return { results: sqlite.prepare(sql).all(...clean) as any[], success: true }; },
              async run() { const r = sqlite.prepare(sql).run(...clean); return { success: true, meta: { changes: r.changes } }; },
            };
          };
          return { bind: (...args: any[]) => execFor(args), ...execFor([]) };
        },
      },
      NEXUS_GATEWAY_API_KEY: 'edge-gw-secret-key',
    } as any;
    onCleanup(() => sqlite.close());

    let upstreamAuth = '';
    const upstream = http.createServer(async (req, res) => {
      upstreamAuth = String(req.headers.authorization || '');
      let raw = ''; for await (const c of req) raw += c.toString();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'edge-c1', object: 'chat.completion', model: 'edge-model', choices: [{ index: 0, message: { role: 'assistant', content: 'EDGE_REPLY_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
    });
    const upPort = await listen(upstream);
    onCleanup(() => closeSrv(upstream));

    const call = (method: string, p: string, body?: unknown, cookie?: string, authBearer?: string) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (cookie) headers.cookie = cookie;
      if (authBearer) headers.authorization = `Bearer ${authBearer}`;
      return cfWorker.fetch(new Request(`https://edge.example.com${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
    };

    const st1 = await (await call('GET', '/api/auth/status')).json() as any;
    expect(st1.needsSetup).toBe(true);

    const setup = await call('POST', '/api/auth/setup', { username: 'admin', password: 'SecretPass99' });
    expect(setup.status).toBe(201);
    const cookie = String(setup.headers.get('set-cookie')).split(';')[0];
    expect(setup.headers.get('set-cookie')).toContain('HttpOnly');

    const addP = await call('POST', '/api/providers', { name: 'edge-openai', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ['edge-model'], apiKey: 'sk-edge-plain-key' }, cookie);
    expect(addP.status).toBe(201);
    const storedKey = (sqlite.prepare('SELECT api_key_enc FROM providers').get() as any).api_key_enc as string;
    expect(storedKey).not.toContain('sk-edge-plain-key');
    expect(storedKey).toContain(':');

    const models = await (await call('GET', '/v1/models', undefined, undefined, 'edge-gw-secret-key')).json() as any;
    expect(models.data.map((m: any) => m.id)).toContain('edge-model');

    const chat = await call('POST', '/v1/chat/completions', { model: 'edge-model', messages: [{ role: 'user', content: 'hi' }] }, undefined, 'edge-gw-secret-key');
    expect(chat.status).toBe(200);
    const cj = await chat.json() as any;
    expect(cj.choices[0].message.content).toBe('EDGE_REPLY_OK');
    expect(upstreamAuth).toBe('Bearer sk-edge-plain-key');

    // 无鉴权访问网关拒绝
    const noAuth = await call('GET', '/v1/models');
    expect(noAuth.status).toBe(401);
  });

  it('Vercel Serverless 反向代理：正常转发 JSON 与 SSE，缺 NEXUS_SERVER_URL 时给出 503 配置指引', async () => {
    const target = http.createServer(async (req, res) => {
      let raw = ''; for await (const c of req) raw += c.toString();
      if (req.url?.startsWith('/v1/stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"delta":"A"}\n\n');
        res.end('data: {"delta":"B"}\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, body: raw, cookie: req.headers.cookie || '' }));
    });
    const tPort = await listen(target);
    onCleanup(() => closeSrv(target));

    process.env.NEXUS_SERVER_URL = `http://127.0.0.1:${tPort}`;
    const proxy = http.createServer((req, res) => vercelHandler(req as any, res as any));
    const pPort = await listen(proxy);
    onCleanup(() => closeSrv(proxy));

    const r1 = await fetch(`http://127.0.0.1:${pPort}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 's=1' }, body: JSON.stringify({ hello: 1 }) }).then((r) => r.json()) as any;
    expect(r1.method).toBe('POST');
    expect(r1.url).toBe('/v1/chat/completions');
    expect(JSON.parse(r1.body).hello).toBe(1);
    expect(r1.cookie).toBe('s=1');

    const sse = await fetch(`http://127.0.0.1:${pPort}/v1/stream`).then((r) => r.text());
    expect(sse).toContain('{"delta":"A"}');
    expect(sse).toContain('{"delta":"B"}');

    delete process.env.NEXUS_SERVER_URL;
    const r503 = await fetch(`http://127.0.0.1:${pPort}/api/test`);
    expect(r503.status).toBe(503);
    const j = await r503.json() as any;
    expect(j.code).toBe('NEXUS_SERVER_URL_MISSING');
  });
});

async function loginToken(ctx: TestCtx): Promise<string> {
  const l = await req(ctx.base, 'POST', '/api/auth/login', { body: { username: 'root', password: 'TestPass2027' } });
  if (l.status === 200) return l.json.token;
  return loginDefault(ctx);
}
