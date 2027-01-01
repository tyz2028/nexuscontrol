// Cloudflare Workers 边缘版轻量控制台页面（零外部 CDN 依赖，内联打包）
export const EDGE_CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NexusControl Edge · Cloudflare Workers</title>
<style>
:root{--bg:#f7f9fc;--surface:#fff;--surface2:#eef4fc;--border:#dde5f2;--accent:#2679d8;--text:#16243a;--muted:#5b6d87;--err:#dc2626;--ok:#16a34a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
header{background:var(--surface);border-bottom:1px solid var(--border);padding:14px 24px;display:flex;align-items:center;justify-content:space-between}
header b{font-size:17px}.badge{font-size:12px;color:var(--accent);background:var(--surface2);padding:3px 10px;border-radius:99px}
main{max-width:980px;margin:28px auto;padding:0 20px}.card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:22px;margin-bottom:20px}
input,select,textarea{width:100%;padding:9px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);font:inherit;margin:5px 0 12px}
label{font-size:12px;color:var(--muted)}button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 16px;font:inherit;cursor:pointer;margin-right:8px}
button.ghost{background:var(--surface2);color:var(--text)}button.danger{background:transparent;color:var(--err);border:1px solid #fecaca}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px}.tabs button.active{background:var(--text)}
pre{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:12px;overflow:auto;font-size:12px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--border);font-size:13px;vertical-align:top}
.msg{padding:10px 12px;border-radius:8px;margin:10px 0;display:none}.msg.ok{display:block;background:#ecfdf5;color:var(--ok)}.msg.err{display:block;background:#fef2f2;color:var(--err)}
.muted{color:var(--muted);font-size:12px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:700px){.grid2{grid-template-columns:1fr}}
</style></head><body>
<header><b>NexusControl Edge <span class="badge">Cloudflare Workers + D1</span></b><div id="who"></div></header>
<main>
<div id="msg" class="msg"></div>
<div id="authCard" class="card" style="max-width:440px;margin:40px auto">
  <h3 id="authTitle">初始化管理员账号</h3>
  <p class="muted" id="authHint">首次访问请设置管理员用户名与密码，密码以 PBKDF2-SHA256 哈希存入 D1。</p>
  <label>用户名</label><input id="username" value="root" autocomplete="username">
  <label>密码</label><input id="password" type="password" autocomplete="current-password">
  <button onclick="submitAuth()" id="authBtn">创建并登录</button>
</div>
<div id="app" style="display:none">
  <div class="tabs">
    <button data-tab="providers" class="active" onclick="switchTab('providers')">模型供应商</button>
    <button data-tab="gateway" onclick="switchTab('gateway')">网关密钥与模型</button>
    <button data-tab="chat" onclick="switchTab('chat')">在线对话测试</button>
    <button data-tab="about" onclick="switchTab('about')">边缘版说明</button>
  </div>
  <div id="tab-providers" class="card">
    <h3 style="margin-top:0">添加模型供应商</h3>
    <div class="grid2"><div><label>标识名称（英文，如 openai-main）</label><input id="pName" placeholder="openai-main"></div>
    <div><label>显示名称</label><input id="pLabel" placeholder="OpenAI 主力"></div></div>
    <div class="grid2"><div><label>协议</label><select id="pProtocol"><option value="openai">OpenAI 兼容 (/chat/completions)</option><option value="anthropic">Anthropic 原生 (/v1/messages)</option></select></div>
    <div><label>Base URL</label><input id="pBase" placeholder="https://api.openai.com/v1"></div></div>
    <label>可用模型（逗号分隔）</label><input id="pModels" placeholder="gpt-4o-mini,gpt-4o">
    <label>API Key（AES-GCM 加密后存入 D1）</label><input id="pKey" type="password" placeholder="sk-...">
    <button onclick="addProvider()">保存供应商</button>
    <h4>已配置供应商</h4><div id="provList"></div>
  </div>
  <div id="tab-gateway" class="card" style="display:none">
    <h3 style="margin-top:0">模型网关接入</h3>
    <p class="muted">任何兼容 OpenAI / Anthropic 客户端、Codex、Claude Code 都可以把 Base URL 指向本 Worker 域名，并使用下方网关密钥鉴权（请求体与 SSE 流原生透传上游，不丢失 tools/tool_calls）。</p>
    <label>Base URL</label><pre id="gwBase"></pre>
    <label>网关密钥（Bearer Token）</label><pre id="gwKey"></pre>
    <button class="ghost" onclick="rotateKey()">重新生成网关密钥</button>
    <h4>聚合模型列表</h4><pre id="modelList"></pre>
  </div>
  <div id="tab-chat" class="card" style="display:none">
    <h3 style="margin-top:0">在线对话测试</h3>
    <label>模型</label><input id="cModel" placeholder="gpt-4o-mini">
    <label>提示词</label><textarea id="cText" rows="3">你好，请用一句话介绍自己。</textarea>
    <button onclick="runChat()">发送请求</button><button class="ghost" onclick="runStreamChat()">流式测试 (SSE)</button>
    <pre id="chatOut" style="margin-top:14px"></pre>
  </div>
  <div id="tab-about" class="card" style="display:none">
    <h3 style="margin-top:0">Cloudflare Workers 边缘版边界说明</h3>
    <ul>
      <li><b>可用：</b>管理员登录（PBKDF2）、D1 数据库持久化、AES-GCM 加密供应商密钥、OpenAI / Anthropic 原生协议网关（保留工具调用与 SSE 流）、聚合模型列表。</li>
      <li><b>不可直接运行在纯 Worker Isolate：</b>node:sqlite 本地文件库、node:child_process 拉起 Codex/Claude CLI、PTY 终端、守护进程文件写入。如需完整功能，请使用 Cloudflare Containers 运行官方 Docker 镜像，或用本项目的 Vercel / Nginx 反向代理连接常驻服务端。</li>
    </ul>
    <button class="ghost" onclick="logout()">退出登录</button>
  </div>
</div>
</main>
<script>
const $ = (id) => document.getElementById(id);
let setupMode = false;
function toast(text, ok) { const m = $('msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); setTimeout(() => { m.className = 'msg'; }, 4500); }
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || ('HTTP ' + r.status));
  return j;
}
async function init() {
  const st = await api('/api/auth/status');
  setupMode = st.needsSetup;
  if (st.user) { showApp(st.user); return; }
  $('authTitle').textContent = st.needsSetup ? '初始化管理员账号' : '登录 NexusControl Edge';
  $('authHint').textContent = st.needsSetup ? '首次访问请设置管理员密码，密码哈希存入 D1。' : '请输入管理员账号与密码。';
  $('authBtn').textContent = st.needsSetup ? '创建并登录' : '登录';
}
async function submitAuth() {
  try {
    const body = { username: $('username').value, password: $('password').value };
    const r = await api(setupMode ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body: JSON.stringify(body) });
    showApp(r.user); toast('已登录', true);
  } catch (e) { toast(e.message, false); }
}
async function showApp(user) {
  $('authCard').style.display = 'none'; $('app').style.display = 'block';
  $('who').innerHTML = '<span class="muted">' + user.username + '</span> <button class="ghost" style="margin-left:8px;padding:4px 10px" onclick="logout()">退出</button>';
  $('gwBase').textContent = location.origin + '/v1';
  loadProviders(); loadGateway();
}
async function logout() { await api('/api/auth/logout', { method: 'POST' }); location.reload(); }
function switchTab(name) {
  for (const t of ['providers', 'gateway', 'chat', 'about']) { $('tab-' + t).style.display = t === name ? 'block' : 'none'; }
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
}
async function loadProviders() {
  const { items } = await api('/api/providers');
  $('provList').innerHTML = items.length ? '<table><tr><th>名称</th><th>协议 / Base URL</th><th>模型</th><th></th></tr>' + items.map((p) =>
    '<tr><td><b>' + esc(p.label) + '</b><br><span class="muted">' + esc(p.name) + '</span></td><td>' + esc(p.protocol) + '<br>' + esc(p.baseUrl) + '</td><td>' + esc((p.models || []).join(', ')) + '</td><td><button class="danger" onclick="delProvider(\\'' + p.id + '\\')">删除</button></td></tr>'
  ).join('') + '</table>' : '<p class="muted">尚未添加模型供应商。</p>';
}
async function addProvider() {
  try {
    await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: $('pName').value, label: $('pLabel').value || $('pName').value, protocol: $('pProtocol').value, baseUrl: $('pBase').value, models: $('pModels').value.split(',').map((s) => s.trim()).filter(Boolean), apiKey: $('pKey').value }) });
    toast('供应商已保存', true); loadProviders(); loadGateway();
  } catch (e) { toast(e.message, false); }
}
async function delProvider(id) { await api('/api/providers/' + id, { method: 'DELETE' }); loadProviders(); loadGateway(); }
async function loadGateway() {
  try {
    const g = await api('/api/edge/gateway-key');
    $('gwKey').textContent = g.apiKey;
    const m = await fetch('/v1/models', { headers: { authorization: 'Bearer ' + g.apiKey } }).then((r) => r.json());
    $('modelList').textContent = JSON.stringify((m.data || []).map((x) => x.id), null, 2);
    if ((m.data || []).length && !$('cModel').value) $('cModel').value = m.data[0].id;
  } catch (e) { $('modelList').textContent = e.message; }
}
async function rotateKey() { await api('/api/edge/gateway-key', { method: 'POST' }); loadGateway(); toast('已轮换网关密钥', true); }
async function runChat() {
  try {
    const r = await fetch('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: $('cModel').value, messages: [{ role: 'user', content: $('cText').value }] }) });
    $('chatOut').textContent = JSON.stringify(await r.json(), null, 2);
  } catch (e) { $('chatOut').textContent = e.message; }
}
async function runStreamChat() {
  $('chatOut').textContent = '';
  const r = await fetch('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: $('cModel').value, stream: true, messages: [{ role: 'user', content: $('cText').value }] }) });
  if (!r.body) return;
  const reader = r.body.getReader(), dec = new TextDecoder();
  while (true) { const { done, value } = await reader.read(); if (done) break; $('chatOut').textContent += dec.decode(value, { stream: true }); }
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
init().catch((e) => toast(e.message, false));
</script></body></html>`;
