/* NexusControl v0.4.0 扩展视图：智能体接管、BOT 协作、工作技能库、插件双市场、GitHub 工作台 */
/* global S, $, $$, esc, api, toast, render, refreshCurrent, pill, loadPublic, applyPublic, fmtTime, handleExtraAction, handleExtraForm */

const __prevExtraActionV040 = typeof handleExtraAction === 'function' ? handleExtraAction : null;
const __prevExtraFormV040 = typeof handleExtraForm === 'function' ? handleExtraForm : null;

function v040ModelsOf(p) {
  if (Array.isArray(p.models)) return p.models;
  try { return JSON.parse(p.models || '[]'); } catch { return []; }
}
function v040Providers() { return S.data.v040Providers?.providers || S.data.providers?.providers || []; }
function v040ProviderOpts(selected) {
  return `<option value="">（默认路由 / 自动选择）</option>` + v040Providers().map((p) => `<option value="${esc(p.id)}" ${selected === p.id ? 'selected' : ''}>${esc(p.label || p.name)}（${esc(p.protocol)}）</option>`).join('');
}
function v040AgentOpts(selected, includeBuiltin = false) {
  const items = S.data.v040Catalog?.items || [];
  return `${includeBuiltin ? `<option value="builtin" ${selected === 'builtin' ? 'selected' : ''}>内置模型网关（直接对话，无需本地 CLI）</option>` : ''}${items.map((a) => `<option value="${esc(a.id)}" ${selected === a.id ? 'selected' : ''}>${esc(a.name)}（${a.installed ? '已安装' : '未安装'}）</option>`).join('')}`;
}
function v040RiskPill(r) {
  if (r === 'high' || r === 'critical') return pill(r, 'err');
  if (r === 'medium') return pill(r, 'warn');
  return pill(r || 'low', 'ok');
}
function v040StatusPill(s) {
  const map = { done: ['ok', '完成'], completed: ['ok', '完成'], running: ['accent', '运行中'], error: ['err', '失败'], stopped: ['warn', '已停止'], pending: ['warn', '等待中'], denied: ['err', '已拒绝'] };
  const [cls, label] = map[s] || ['accent', s];
  return pill(label || s, cls);
}
function v040ParseArgs(str) {
  if (!str || !String(str).trim()) return {};
  const v = JSON.parse(str);
  return v;
}

/* ---------------- 数据加载 ---------------- */
async function refreshV040(v) {
  const provs = await api('/api/providers').catch(() => ({ providers: [] }));
  S.data.v040Providers = provs;
  if (v === 'agents') {
    const [cat, runs] = await Promise.all([api('/api/agents/catalog'), api('/api/agents/runs').catch(() => ({ items: [] }))]);
    S.data.v040Catalog = cat; S.data.agentRuns = runs.items;
    if (S.activeRunId) S.activeRunDetail = (await api(`/api/agents/runs/${S.activeRunId}`).catch(() => ({ run: null }))).run;
  } else if (v === 'bots') {
    const [b, t, sk, g] = await Promise.all([
      api('/api/bots'), api('/api/bots/templates'), api('/api/skill-library').catch(() => ({ items: [] })), api('/api/bots/grants'),
      api('/api/agents/catalog').catch(() => ({ items: [] })),
    ]);
    S.data.bots = b; S.data.botTemplates = t.items; S.data.skillLibBrief = sk.items; S.data.botGrants = g;
    const cat = await api('/api/agents/catalog').catch(() => ({ items: [] }));
    S.data.v040Catalog = cat;
    if (S.activeBotId) {
      S.botMessages = (await api(`/api/bots/chats/${S.botChatId || ''}/messages`).catch(() => ({ items: [] }))).items || [];
      if (!S.botChatId) {
        const d = await api(`/api/bots/${S.activeBotId}`).catch(() => null);
        if (d?.chats?.[0]) {
          S.botChatId = d.chats[0].id;
          S.botChats = d.chats;
          S.botMessages = (await api(`/api/bots/chats/${S.botChatId}/messages`).catch(() => ({ items: [] }))).items || [];
        }
      } else {
        S.botChats = (await api(`/api/bots/${S.activeBotId}`).catch(() => ({ chats: [] }))).chats;
      }
    }
    if (S.activeGroupId) {
      S.groupMessages = (await api(`/api/bots/chats/gchat_${S.activeGroupId}/messages`).catch(() => ({ items: [] }))).items || [];
    }
  } else if (v === 'skills') {
    S.data.skillsLib = await api('/api/skill-library');
    if (S.activeSkillSlug) {
      const d = await api(`/api/skill-library/${encodeURIComponent(S.activeSkillSlug)}?scope=${S.activeSkillScope || 'user'}`).catch(() => null);
      S.skillDetail = d || null;
    }
  } else if (v === 'market') {
    S.data.market = await api(`/api/market/plugins?q=${encodeURIComponent(S.marketQ || '')}&category=${encodeURIComponent(S.marketCat || '')}`);
    if (S.activeCapsPluginId) S.pluginCaps = await api(`/api/plugins/${encodeURIComponent(S.activeCapsPluginId)}/capabilities`).catch((e) => ({ error: e.message, themes: [], tools: [] }));
  } else if (v === 'github') {
    S.data.gh = await api('/api/github/status');
    S.data.ghWebhook = await api('/api/github/webhook').catch(() => null);
    if (S.data.gh?.connected) {
      const [ov, repos] = await Promise.all([
        api('/api/github/overview').catch((e) => ({ error: e.message })),
        api(`/api/github/repos?q=${encodeURIComponent(S.ghRepoSearch || '')}`).catch((e) => ({ items: [], error: e.message })),
      ]);
      S.data.ghOverview = ov; S.data.ghRepos = repos.items || [];
      const full = S.ghRepoFull || (repos.items?.[0]?.fullName) || '';
      if (full && full.includes('/')) {
        S.ghRepoFull = full;
        const [owner, repo] = full.split('/');
        const [iss, prs, acts, rels] = await Promise.all([
          api(`/api/github/repos/${owner}/${repo}/issues?state=all`).catch(() => ({ items: [] })),
          api(`/api/github/repos/${owner}/${repo}/pulls?state=open`).catch(() => ({ items: [] })),
          api(`/api/github/repos/${owner}/${repo}/actions`).catch(() => ({ items: [] })),
          api(`/api/github/repos/${owner}/${repo}/releases`).catch(() => ({ items: [] })),
        ]);
        S.ghIssues = iss.items; S.ghPulls = prs.items; S.ghActions = acts.items; S.ghReleases = rels.items;
      }
    }
  }
}

/* ---------------- 智能体接管页 ---------------- */
function viewAgents() {
  const cat = S.data.v040Catalog;
  if (!cat) return loadingCard('正在扫描本机编码智能体…');
  const items = cat.items || [];
  const installedCount = items.filter((a) => a.installed).length;
  const activeNative = (cat.takeovers || []).filter((t) => t.active);
  const runs = S.data.agentRuns || [];
  const jobs = cat.installJobs || [];
  const tab = S.agentViewTab || 'agents';
  const nativeItems = items.filter((a) => a.nativeSupported);

  const tabsHtml = [['agents', '智能体接管与拉起'], ['native', '原生配置接管'], ['runs', `执行记录与输出 (${runs.filter((r) => r.status === 'running').length} 运行中)`]]
    .map(([k, l]) => `<button class="small ${tab === k ? '' : 'ghost'}" data-action="agent-view-tab" data-tab="${k}">${l}</button>`).join('');

  let body = '';
  if (tab === 'agents') {
    body = `
      <div class="card">
        <div class="row between"><b>模型与网关参数（用于拉起会话）</b><span class="muted small">所有会话默认使用隔离配置目录，不污染你的个人配置</span></div>
        <div class="row" style="margin-top:10px;flex-wrap:wrap">
          <label class="field grow">模型供应商<select id="ag-provider">${v040ProviderOpts(S.agProviderId)}</select></label>
          <label class="field grow">模型名<input id="ag-model" placeholder="如 gpt-5 / claude-sonnet-4-5 / deepseek-chat" value="${esc(S.agModel || '')}"/></label>
          <label class="field grow">默认工作目录 cwd（留空则用数据目录）<input id="ag-cwd" placeholder="可选"/></label>
        </div>
      </div>
      <div class="grid two" style="margin-top:14px">
        ${items.map((a) => `
          <div class="card" style="margin:0">
            <div class="row between">
              <div><b style="font-size:15px">${esc(a.name)}</b> <span class="mono muted small">${esc(a.id)}</span></div>
              ${a.installed ? pill('已安装', 'ok') : pill('未安装', '')}
            </div>
            <div class="muted small" style="margin-top:6px">${esc(a.note || a.configDirHint || '')}</div>
            <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px">
              ${a.version ? `<span class="pill accent">${esc(a.version)}</span>` : ''}
              ${a.nativeSupported ? '<span class="pill ok">支持原生接管</span>' : ''}
              ${a.acp ? `<span class="pill ${a.acpAvailable ? 'ok' : ''}">ACP ${a.acpAvailable ? '可用' : '需适配器'}</span>` : ''}
              ${a.nativeTakeoverId ? `<span class="pill warn">原生接管中</span>` : ''}
            </div>
            ${a.executable ? `<div class="mono small muted" style="margin-top:6px">${esc(a.executable)}</div>` : `<div class="mono small muted" style="margin-top:6px">${esc(a.installCommand)}</div>`}
            <div class="row" style="margin-top:12px;flex-wrap:wrap">
              ${!a.installed ? `<button class="small" data-action="agent-install" data-id="${esc(a.id)}">一键安装 CLI</button>` : ''}
              <button class="small ghost" data-action="agent-preview" data-id="${esc(a.id)}">隔离接管预览</button>
              <button class="small" data-action="agent-quick-run" data-id="${esc(a.id)}" data-surface="${a.acpAvailable && a.acp?.mode === 'native' ? 'acp' : 'cli'}">拉起会话</button>
            </div>
            ${S.agentPreviewId === a.id && S.agentPreview ? `<div style="margin-top:10px"><div class="muted small">隔离环境变量预览（密钥已脱敏）与写入的隔离配置文件：</div><pre class="out" style="max-height:260px;overflow:auto">${esc(JSON.stringify({ env: S.agentPreview.env, files: S.agentPreview.files }, null, 2))}</pre><button class="small ghost" data-action="agent-preview-close">收起</button></div>` : ''}
            ${S.agentRunFormId === a.id ? `
              <form data-form="agent-run" class="col" style="margin-top:12px;background:var(--surface-2);padding:12px;border-radius:10px">
                <input type="hidden" name="agentId" value="${esc(a.id)}"/>
                <div class="row"><label class="field grow">执行协议<select name="surface"><option value="cli" selected>CLI 无头模式（参数模板传提示词）</option><option value="acp" ${a.acpAvailable && a.acp?.mode === 'native' ? 'selected' : ''}>ACP 协议（结构化会话，需本机 ACP 可执行）</option></select></label></div>
                <label class="field">任务提示词<textarea name="prompt" rows="3" required placeholder="例如：阅读当前目录代码，列出 3 个可以改进的点"></textarea></label>
                <div class="row"><input name="command" placeholder="可选：自定义可执行文件路径（高级）" class="grow"/><button class="small">启动后台任务</button></div>
              </form>` : ''}
          </div>`).join('')}
      </div>
      ${jobs.length ? `<div class="card" style="margin-top:16px"><b>CLI 安装任务</b>${jobs.map((j) => `<div style="margin-top:8px"><div class="row between"><span class="small mono">${esc(j.command)}</span>${v040StatusPill(j.status)}</div><pre class="out" style="max-height:140px;overflow:auto">${esc(j.output.slice(-2000))}</pre></div>`).join('')}</div>` : ''}`;
  } else if (tab === 'native') {
    body = `
      <div class="banner-warn"><div><b>原生接管会直接修改你的真实配置文件</b><div class="small muted">写入前自动逐字节备份原文件快照；支持下方一键恢复、全部恢复，或服务停止时在终端执行 <span class="mono">nexuscontrol restore-providers</span> 离线恢复。</div></div></div>
      <div class="card">
        <form data-form="agent-native" class="col">
          <div class="row" style="flex-wrap:wrap">
            <label class="field grow">目标工具<select name="agentId">${nativeItems.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}（${esc(a.configDirHint || '原生配置')}）</option>`).join('')}</select></label>
            <label class="field grow">模型供应商<select name="providerId">${v040ProviderOpts(S.agProviderId)}</select></label>
            <label class="field grow">模型名<input name="model" required placeholder="例如 gpt-5 / claude-sonnet-4-5"/></label>
          </div>
          <label class="field">自定义 HOME 目录（可选，留空用系统真实用户 HOME）<input name="homeDir" placeholder="一般留空即可"/></label>
          <div class="row"><button class="small">写入原生接管配置</button><button type="button" class="small danger" data-action="agent-native-restore-all">一键全部恢复原配置</button></div>
        </form>
      </div>
      <div class="card" style="margin-top:14px">
        <h3 style="margin-top:0">接管记录（共 ${activeNative.length} 项生效中）</h3>
        <div class="table-wrap"><table><thead><tr><th>工具</th><th>模型 / 供应商</th><th>写入文件</th><th>状态</th><th>时间</th><th>操作</th></tr></thead><tbody>
          ${(cat.takeovers || []).map((t) => `<tr><td class="mono">${esc(t.agentId)}</td><td>${esc(t.model)}<div class="small muted">${esc(t.providerId || '')}</div></td><td class="small mono">${(t.files || []).map((f) => esc(f)).join('<br/>')}</td><td>${t.active ? pill('生效中', 'warn') : pill('已恢复', 'ok')}</td><td class="small">${fmtTime(t.createdAt)}</td><td>${t.active ? `<button class="small danger" data-action="agent-native-restore" data-id="${esc(t.id)}">恢复此配置</button>` : '—'}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无原生接管记录</td></tr>'}
        </tbody></table></div>
      </div>`;
  } else {
    body = `<div class="card">
      <div class="row between"><h3 style="margin:0">后台执行记录</h3><button class="small ghost" data-action="refresh">刷新</button></div>
      <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>智能体</th><th>模式 / 模型</th><th>状态</th><th>命令</th><th>操作</th></tr></thead><tbody>
        ${runs.map((r) => `<tr><td>${esc(r.agentId)}</td><td>${esc(r.surface)}<div class="small muted">${esc(r.model)}</div></td><td>${v040StatusPill(r.status)}</td><td class="mono small">${esc(r.command)} ${esc((r.args || []).join(' ').slice(0, 80))}</td><td><div class="row"><button class="small ghost" data-action="agent-run-view" data-id="${esc(r.id)}">查看输出</button>${r.status === 'running' ? `<button class="small danger" data-action="agent-run-stop" data-id="${esc(r.id)}">停止</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="5" class="muted">还没有执行过任务</td></tr>'}
      </tbody></table></div>
      ${S.activeRunDetail ? `<div style="margin-top:14px"><div class="row between"><b>输出日志 · ${esc(S.activeRunDetail.id)} ${v040StatusPill(S.activeRunDetail.status)}</b><span class="small muted">目录：${esc(S.activeRunDetail.cwd)}</span></div><pre class="out" style="max-height:420px;overflow:auto;white-space:pre-wrap">${esc(S.activeRunDetail.output || S.activeRunDetail.stderr || '（暂无输出，CLI 运行中）')}</pre></div>` : ''}
    </div>`;
  }
  return `<div class="row between" style="margin-bottom:14px;flex-wrap:wrap"><div><h2 style="margin:0">智能体接管中心 <span class="pill accent">${installedCount} / ${items.length} 已安装</span></h2><p class="muted small" style="margin:4px 0 0">一个控制台统一接管 Codex、Claude Code、ZCode、CodeBuddy、DeepSeek Harness 等编码 CLI / ACP 工具</p></div><button class="small ghost" data-action="refresh">重新扫描</button></div>
  <div class="row" style="margin-bottom:14px">${tabsHtml}</div>${body}`;
}

/* ---------------- BOT 常驻协作页 ---------------- */
function viewBots() {
  const data = S.data.bots;
  if (!data) return loadingCard('正在加载 BOT 团队…');
  const list = data.items || [];
  const tab = S.botTab || 'bots';
  const activeBot = list.find((b) => b.id === S.activeBotId);
  const tabs = [['bots', `Bot 成员 (${list.length})`], ['groups', `Bot 群组 (${(data.groups || []).length})`], ['grants', '委派授权与审计'], ['create', '新建常驻 BOT']]
    .map(([k, l]) => `<button class="small ${tab === k ? '' : 'ghost'}" data-action="bot-tab" data-tab="${k}">${l}</button>`).join('');

  let body = '';
  if (tab === 'bots') {
    body = `<div class="row" style="align-items:flex-start;gap:16px;flex-wrap:wrap">
      <div style="flex:1;min-width:280px">
        ${list.map((b) => `
          <div class="card" style="margin-bottom:10px;border-color:${S.activeBotId === b.id ? 'var(--accent)' : 'var(--border)'}" data-action="bot-open" data-id="${esc(b.id)}">
            <div class="row between">
              <div class="row"><span style="display:inline-flex;width:36px;height:36px;border-radius:10px;align-items:center;justify-content:center;color:#fff;font-weight:700;background:${esc(b.color || '#2679d8')}">${esc(b.name.slice(0, 1))}</span><div><b>${esc(b.name)}</b><div class="small muted mono">${esc(b.slug)}</div></div></div>
              <div>${b.paused ? pill('已暂停', 'warn') : b.running ? pill('执行中', 'accent') : pill('常驻在线', 'ok')}</div>
            </div>
            <div class="row" style="margin-top:8px"><span class="pill">接管：${esc(b.agentId === 'builtin' ? '内置模型网关' : b.agentId)}</span>${b.model ? `<span class="pill">${esc(b.model)}</span>` : ''}${(b.skills || []).length ? `<span class="pill accent">技能 ${b.skills.length}</span>` : ''}</div>
            <div class="row" style="margin-top:10px" onclick="event.stopPropagation()">
              <button class="small ghost" data-action="bot-toggle-pause" data-id="${esc(b.id)}" data-paused="${b.paused ? '0' : '1'}">${b.paused ? '启用' : '暂停'}</button>
              <button class="small danger" data-action="bot-delete" data-id="${esc(b.id)}">删除</button>
            </div>
          </div>`).join('') || `<div class="card"><p class="muted">还没有常驻 BOT。点击上方「新建常驻 BOT」创建一个接管编码智能体或内置模型的 BOT。</p></div>`}
      </div>
      <div style="flex:2;min-width:320px">
        ${activeBot ? viewBotChatPanel(activeBot) : `<div class="card"><h3 style="margin-top:0">什么是 BOT？</h3><p class="muted">BOT 是 NexusControl 里的<b>常驻接管型智能体</b>：它有自己的 <span class="mono">SOUL.md</span>（角色设定）、<span class="mono">MEMORY.md</span>（持久记忆）、授权目录白名单、挂载技能与定时计划。它本身可以不跑模型，而是<b>接管 Codex / Claude Code / CodeBuddy / DSH 等编码智能体</b>执行任务，也能通过 <span class="mono">/handoff @成员 任务</span> 把子任务接力给其他 Bot（默认需授予委派权限）。</p><p class="muted small">从左侧选择一个 BOT 开始对话，或新建一个属于你的常驻 BOT。</p></div>`}
      </div>
    </div>`;
  } else if (tab === 'groups') {
    const groups = data.groups || [];
    body = `<div class="grid two">
      <div class="card">
        <h3 style="margin-top:0">新建 Bot 群组</h3>
        <form data-form="bot-group-create" class="col">
          <label class="field">群组名称<input name="name" required placeholder="例如：全栈研发团队"/></label>
          <label class="field">协作模式<select name="mode"><option value="parallel">并行讨论（各自回答并汇总）</option><option value="sequential">顺序接力（前一位结论传给下一位）</option><option value="coordinator">协调者复核（成员先答、协调者统一汇总）</option><option value="independent">独立评审（互不参考的独立答案）</option></select></label>
          <label class="field">协调者（coordinator 模式使用）<select name="coordinatorId"><option value="">默认第一位成员</option>${list.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}</select></label>
          <div class="field">选择群成员（至少 1 人）<div class="row" style="flex-wrap:wrap">${list.map((b) => `<label class="small" style="flex-direction:row;align-items:center;gap:4px"><input type="checkbox" name="memberIds" value="${esc(b.id)}"/>${esc(b.name)}</label>`).join('') || '<span class="muted">请先创建 BOT</span>'}</div></div>
          <label class="field">授权工作目录（可选）<input name="workingDir" placeholder="留空则各 Bot 使用自身目录"/></label>
          <button class="small">创建群组</button>
        </form>
      </div>
      <div class="card">
        <h3 style="margin-top:0">已有群组</h3>
        ${groups.map((g) => `<div class="list-item row between" style="margin-bottom:8px"><div><b>${esc(g.name)}</b><div class="small muted">模式 ${esc(g.mode)} · 成员 ${(g.memberIds || []).length} 人</div></div><div class="row"><button class="small ghost" data-action="bot-group-open" data-id="${esc(g.id)}">群聊</button><button class="small danger" data-action="bot-group-del" data-id="${esc(g.id)}">解散</button></div></div>`).join('') || '<p class="muted small">暂无群组</p>'}
      </div>
    </div>
    ${S.activeGroupId ? `<div class="card" style="margin-top:14px">
      <div class="row between"><h3 style="margin-top:0">群聊时间线</h3><span class="muted small">支持在发言中 @成员名 或 @everyone 指定发言人</span></div>
      <div class="col" style="max-height:360px;overflow:auto">${(S.groupMessages || []).map((m) => `<div style="padding:8px 10px;border-radius:8px;background:${m.role === 'user' ? 'var(--surface-2)' : 'var(--bg)'};border:1px solid var(--border)"><div class="small muted">${m.role === 'user' ? '你' : esc(list.find((x) => x.id === m.botId)?.name || m.botId || '系统')}</div><div style="white-space:pre-wrap">${esc(m.content)}</div></div>`).join('') || '<span class="muted small">还没有群聊消息</span>'}</div>
      <form data-form="bot-group-send" class="col" style="margin-top:12px"><input type="hidden" name="groupId" value="${esc(S.activeGroupId)}"/><textarea name="text" rows="2" required placeholder="发言，例如：@everyone 各自用一句话汇报当前最擅长的任务"></textarea><button class="small" style="align-self:flex-start">发送到群聊</button></form>
    </div>` : ''}`;
  } else if (tab === 'grants') {
    const grants = S.data.botGrants?.items || [];
    body = `<div class="card">
      <h3 style="margin-top:0">Bot 间委派授权（默认拒绝未授权自主委派）</h3>
      <form data-form="bot-grant-create" class="row" style="flex-wrap:wrap;align-items:flex-end">
        <label class="field">发起方 BOT<select name="sourceBotId">${list.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}</select></label>
        <label class="field">目标 BOT<select name="targetBotId">${list.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}</select></label>
        <label class="field">权限范围<select name="scope"><option value="read_only">read_only（只读）</option><option value="workspace">workspace（工作目录内执行）</option></select></label>
        <label class="field">有效期（小时，0 为永久）<input name="hours" type="number" value="24"/></label>
        <button class="small">授予权限</button>
      </form>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>发起方</th><th>目标</th><th>范围</th><th>状态</th><th>到期</th><th></th></tr></thead><tbody>
        ${grants.map((g) => `<tr><td>${esc(list.find((b) => b.id === g.sourceBotId)?.name || g.sourceBotId)}</td><td>${esc(list.find((b) => b.id === g.targetBotId)?.name || g.targetBotId)}</td><td>${esc(g.scope)}</td><td>${g.active ? pill('生效中', 'ok') : pill('已失效', '')}</td><td class="small">${g.expiresAt ? fmtTime(g.expiresAt) : '永久'}</td><td>${g.active ? `<button class="small danger" data-action="bot-grant-revoke" data-id="${esc(g.id)}">撤销</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">尚未授予任何委派权限</td></tr>'}
      </tbody></table></div>
    </div>
    <div class="card" style="margin-top:14px">
      <h3 style="margin-top:0">委派任务与审计记录</h3>
      <div class="table-wrap"><table><thead><tr><th>时间</th><th>状态</th><th>范围 / 方向</th><th>任务内容</th><th>结果摘要</th><th>审计轨迹</th></tr></thead><tbody>
        ${(data.delegations || []).map((d) => `<tr><td class="small">${fmtTime(d.createdAt)}</td><td>${v040StatusPill(d.status)}</td><td>${esc(d.scope)}<div class="small muted">${esc(d.direction)}</div></td><td class="small">${esc(d.input.slice(0, 120))}</td><td class="small">${esc((d.result || d.error || '').slice(0, 140))}</td><td class="small mono muted">${(d.audit || []).map((a) => esc(a.action)).join(' → ')}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无委派记录</td></tr>'}
      </tbody></table></div>
    </div>`;
  } else {
    const tpls = S.data.botTemplates || [];
    const skills = S.data.skillLibBrief || [];
    body = `<div class="card">
      <h3 style="margin-top:0">新建常驻接管 BOT</h3>
      <form data-form="bot-create" class="col">
        <div class="row" style="flex-wrap:wrap">
          <label class="field grow">选择模板<select name="templateId">${tpls.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} — ${esc(t.description)}</option>`).join('')}</select></label>
          <label class="field grow">BOT 名称<input name="name" placeholder="例如：主力编码 BOT" required/></label>
        </div>
        <div class="row" style="flex-wrap:wrap">
          <label class="field grow">接管目标（Agent 或内置模型）<select name="agentId">${v040AgentOpts('codex', true)}</select></label>
          <label class="field grow">模型供应商（可选）<select name="providerId">${v040ProviderOpts('')}</select></label>
          <label class="field grow">指定模型（可选）<input name="model" placeholder="留空按供应商默认模型"/></label>
        </div>
        <div class="row" style="flex-wrap:wrap">
          <label class="field grow">默认工作目录 workingDir<input name="workingDir" placeholder="留空使用 BOT 自己的 home 目录"/></label>
          <label class="field grow">权限模式<select name="permissionMode"><option value="same_as_chat">same_as_chat（跟随对话）</option><option value="read_only">read_only（只读审查）</option><option value="workspace">workspace（工作目录内读写）</option></select></label>
        </div>
        <label class="field">授权目录白名单（每行一个绝对路径；留空时只允许 BOT 自身目录）<textarea name="authorizedRoots" rows="2" placeholder="/workspace/my-project"></textarea></label>
        <label class="field">SOUL.md 角色设定（留空使用模板默认人格）<textarea name="soul" rows="4" placeholder="你是负责接管编码 CLI 完成开发任务的常驻智能体…"></textarea></label>
        <div class="field">挂载工作技能（自动注入提示词）<div class="row" style="flex-wrap:wrap">${skills.map((s) => `<label class="small" style="flex-direction:row;align-items:center;gap:4px"><input type="checkbox" name="skills" value="${esc(s.slug)}"/>${esc(s.name)}</label>`).join('') || '<span class="muted small">技能库暂为空，可先前往「工作技能」一键安装内置技能</span>'}</div></div>
        <label class="row" style="align-items:center;flex-direction:row"><input type="checkbox" name="allowDelegation" value="1"/>允许在获得 Grant 时向其他 Bot 发起自主 /handoff</label>
        <button class="small">创建 BOT（自动写入 SOUL.md 与 MEMORY.md）</button>
      </form>
    </div>`;
  }
  return `<div class="row between" style="margin-bottom:12px;flex-wrap:wrap"><div><h2 style="margin:0">BOT 常驻智能体团队</h2><p class="muted small" style="margin:4px 0 0">BOT 接管其他编码智能体执行任务；支持定时计划、群组协作、跨机委派与 Webhook / Telegram 渠道</p></div><button class="small ghost" data-action="refresh">刷新</button></div>
  <div class="row" style="margin-bottom:14px;flex-wrap:wrap">${tabs}</div>${body}`;
}

function viewBotChatPanel(b) {
  const chats = S.botChats || [];
  return `<div class="card">
    <div class="row between"><div><b style="font-size:16px">${esc(b.name)}</b> <span class="small muted mono">${esc(b.agentId)}</span></div><button class="small ghost" data-action="bot-new-chat" data-id="${esc(b.id)}">新会话</button></div>
    <div class="row" style="margin-top:8px;flex-wrap:wrap">
      ${chats.slice(0, 6).map((c) => `<button class="small ${c.id === S.botChatId ? '' : 'ghost'}" data-action="bot-chat-pick" data-id="${esc(c.id)}">${esc(c.title.slice(0, 14))}</button>`).join('')}
    </div>
    <div class="col" style="margin-top:12px;max-height:400px;overflow:auto;min-height:140px;background:var(--bg);padding:12px;border-radius:10px;border:1px solid var(--border)">
      ${(S.botMessages || []).map((m) => `<div style="align-self:${m.role === 'user' ? 'flex-end' : 'flex-start'};max-width:88%;padding:10px 12px;border-radius:10px;background:${m.role === 'user' ? 'var(--accent)' : 'var(--surface)'};color:${m.role === 'user' ? '#fff' : 'var(--text)'};border:1px solid var(--border)"><div style="white-space:pre-wrap;font-size:13px">${esc(m.content)}</div>${m.meta?.runId || m.meta?.toolCalls ? `<div class="small" style="margin-top:4px;opacity:.75">run=${esc(m.meta.runId || '')} ${(m.meta.toolCalls || []).length ? '工具：' + esc(m.meta.toolCalls.slice(0, 4).join(', ')) : ''}</div>` : ''}</div>`).join('') || `<span class="muted small">直接发送任务开始对话。提示：在回复中让 Bot 输出 <span class="mono">/handoff @成员slug 任务</span> 可触发接力（受委派授权控制）。</span>`}
    </div>
    <form data-form="bot-send" class="col" style="margin-top:10px">
      <input type="hidden" name="botId" value="${esc(b.id)}"/><input type="hidden" name="chatId" value="${esc(S.botChatId || '')}"/>
      <div class="row"><input name="cwd" placeholder="本次任务工作目录（须落在授权白名单内，可留空）" class="grow"/></div>
      <textarea name="text" rows="3" required placeholder="输入任务或指令（用户输入 /handoff @成员 任务 可直接显式委派）"></textarea>
      <button class="small" style="align-self:flex-start" ${b.running ? 'disabled' : ''}>${b.running ? 'BOT 正在执行中…' : '发送并接管执行'}</button>
    </form>
    <details style="margin-top:12px"><summary class="small muted" style="cursor:pointer">高级：定时计划、Webhook 与 Telegram 渠道</summary>
      <div class="col" style="margin-top:10px">
        <div class="row" style="flex-wrap:wrap"><span class="small">Webhook 地址：<span class="mono">${esc(location.origin)}/webhook/bots/${esc(b.id)}</span></span><button class="small ghost" data-action="bot-rotate-token" data-id="${esc(b.id)}">重置并显示 Token</button></div>
        ${S.rotatedTokens?.[b.id] ? `<div class="small mono">Webhook Token：<b>${esc(S.rotatedTokens[b.id])}</b>（请求头 Authorization: Bearer &lt;token&gt;，JSON 带 prompt 字段）</div>` : ''}
        <form data-form="bot-schedule-add" class="row" style="flex-wrap:wrap">
          <input type="hidden" name="botId" value="${esc(b.id)}"/>
          <select name="type"><option value="interval">按分钟间隔</option><option value="daily">每天固定时间</option></select>
          <input name="intervalMinutes" type="number" value="60" style="width:110px" placeholder="分钟"/>
          <input name="time" placeholder="HH:MM（每日模式填）" style="width:160px"/>
          <input name="prompt" class="grow" placeholder="定时触发提示词，如：巡检一次服务状态" required/>
          <button class="small ghost">添加计划</button>
        </form>
        <div class="col">
          ${(b.schedules || []).map((s) => `<div class="row between list-item"><span class="small">${s.type === 'daily' ? '每日 ' + esc(s.time || '') : '每 ' + esc(s.intervalMinutes || '') + ' 分钟'}：${esc(s.prompt.slice(0, 60))}</span><button class="small ghost" data-action="bot-schedule-run" data-bot="${esc(b.id)}" data-sched="${esc(s.id)}">立即跑一次</button></div>`).join('') || '<span class="muted small">暂无定时计划</span>'}
        </div>
        <form data-form="bot-channels-save" class="row" style="flex-wrap:wrap;align-items:flex-end">
          <input type="hidden" name="botId" value="${esc(b.id)}"/>
          <label class="row small" style="flex-direction:row;align-items:center"><input type="checkbox" name="webhookEnabled" ${b.channels?.webhook?.enabled ? 'checked' : ''}/>启用 Webhook</label>
          <input name="tgToken" type="password" placeholder="Telegram Bot Token（留空不改）" class="grow"/>
          <input name="tgChats" placeholder="允许 Telegram Chat ID（逗号分隔）" class="grow"/>
          <label class="row small" style="flex-direction:row;align-items:center"><input type="checkbox" name="tgEnabled" ${b.channels?.telegram?.enabled ? 'checked' : ''}/>启用 Telegram</label>
          <button class="small ghost">保存渠道</button>
        </form>
      </div>
    </details>
  </div>`;
}

/* ---------------- 工作技能库页 ---------------- */
function viewSkills() {
  const data = S.data.skillsLib;
  if (!data) return loadingCard('正在加载工作技能库…');
  const installed = data.items || [];
  const builtin = data.builtin || [];
  const installedIds = new Set(installed.map((s) => s.slug));
  const targets = data.targets || [];
  const det = S.skillDetail;

  return `<div class="row between" style="margin-bottom:14px;flex-wrap:wrap">
    <div><h2 style="margin:0">工作技能库（SKILL.md） <span class="pill accent">已安装 ${installed.length}</span></h2><p class="muted small" style="margin:4px 0 0">兼容 Octopus / Claude Code / Codex / CodeBuddy / ZCode / Cursor / Gemini / Copilot 技能规范，一键同步到各 CLI 技能目录</p></div>
    <button data-action="skill-seed-all">一键安装全部 12 个内置技能</button>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h3 style="margin-top:0">内置精选技能市场</h3>
    <div class="grid two" style="margin-top:10px">
      ${builtin.map((b) => { const slug = b.id; const isIn = installedIds.has(slug) || installed.some((x) => x.name === b.name); return `<div class="card" style="margin:0;background:var(--bg)">
        <div class="row between"><b>${esc(b.name)}</b><span class="pill">${esc(b.category || '内置')}</span></div>
        <p class="muted small" style="margin:6px 0">${esc(b.description)}</p>
        <button class="small ${isIn ? 'ghost' : ''}" data-action="skill-seed" data-id="${esc(b.id)}" ${isIn ? 'disabled' : ''}>${isIn ? '已安装' : '一键安装'}</button>
      </div>`; }).join('')}
    </div>
  </div>

  <div class="grid two" style="margin-bottom:16px">
    <div class="card">
      <h3 style="margin-top:0">从 URL / GitHub 导入技能</h3>
      <p class="muted small">支持 SKILL.md 直链、.zip、.tar.gz，或 GitHub 目录链接（https://github.com/owner/repo/tree/main/skills/xxx）。</p>
      <form data-form="skill-import" class="col">
        <input name="url" required placeholder="https://github.com/.../tree/... 或 .../SKILL.md"/>
        <input name="sha256" placeholder="可选：SHA-256 校验值（64 位十六进制）"/>
        <button class="small">立即导入技能库</button>
      </form>
    </div>
    <div class="card">
      <h3 style="margin-top:0">新建 / 编写自定义 SKILL.md</h3>
      <form data-form="skill-save" class="col">
        <div class="row"><input name="name" required placeholder="技能名称（英文或中文）" class="grow"/><input name="version" placeholder="1.0.0" style="width:100px"/></div>
        <input name="description" placeholder="一句话描述该技能何时使用" required/>
        <textarea name="body" rows="3" placeholder="## 工作步骤&#10;1. 先阅读上下文…" required></textarea>
        <button class="small">保存到技能库</button>
      </form>
    </div>
  </div>

  <div class="row" style="align-items:flex-start;gap:16px;flex-wrap:wrap">
    <div style="flex:1.4;min-width:300px">
      <div class="card">
        <h3 style="margin-top:0">已安装技能</h3>
        ${installed.map((s) => `<div class="list-item row between" style="margin-bottom:8px">
          <div><b>${esc(s.name)}</b> <span class="mono small muted">${esc(s.slug)}</span><div class="small muted">${esc(s.description.slice(0, 90))}</div><div class="small" style="margin-top:4px">${(s.syncedTargets || []).length ? '已同步：' + s.syncedTargets.map((t) => `<span class="pill accent">${esc(t)}</span>`).join(' ') : '<span class="muted">尚未同步到客户端目录</span>'}</div></div>
          <div class="row"><button class="small ghost" data-action="skill-view" data-slug="${esc(s.slug)}" data-scope="${esc(s.scope)}">管理与同步</button><button class="small danger" data-action="skill-del" data-slug="${esc(s.slug)}">删除</button></div>
        </div>`).join('') || '<p class="muted">技能库为空，点击上方安装内置技能或从 URL 导入。</p>'}
      </div>
    </div>
    <div style="flex:1.6;min-width:300px">
      ${det ? `<div class="card">
        <div class="row between"><h3 style="margin:0">${esc(det.entry.name)}</h3><span class="mono small muted">${esc(det.entry.dirPath)}</span></div>
        <div class="row" style="margin:10px 0;flex-wrap:wrap">${(det.targets || []).map((t) => `<span class="pill ${t.installedVersion ? 'ok' : ''}">${esc(t.label)}${t.installedVersion ? ': v' + esc(t.installedVersion) : ''}</span>`).join('')}</div>
        <form data-form="skill-sync" class="col">
          <input type="hidden" name="slug" value="${esc(det.entry.slug)}"/><input type="hidden" name="scope" value="${esc(det.entry.scope)}"/><input type="hidden" name="projectRoot" value="${esc(det.entry.projectRoot || '')}"/>
          <div class="field">同步到以下客户端技能目录（全局 ~/.xxx/skills 或项目目录）<div class="row" style="flex-wrap:wrap">${targets.map((t) => `<label class="small" style="flex-direction:row;align-items:center;gap:4px"><input type="checkbox" name="targetIds" value="${esc(t.id)}" ${t.defaultSelected ? 'checked' : ''}/>${esc(t.label)}</label>`).join('')}</div></div>
          <label class="field">额外自定义父目录（每行一个绝对路径，会写入其父目录下的 &lt;slug&gt;/SKILL.md）<textarea name="customDirs" rows="2" placeholder="/tmp/test-skills"></textarea></label>
          <button class="small">一键同步到选中目标</button>
        </form>
        <h4 style="margin-bottom:6px">SKILL.md 正文预览</h4>
        <pre class="out" style="max-height:360px;overflow:auto">${esc(det.entry.body)}</pre>
      </div>` : `<div class="card"><p class="muted">点击左侧任意技能的「管理与同步」，查看 SKILL.md 全文与 8 个客户端目录的安装状态，一键原子同步。</p></div>`}
    </div>
  </div>`;
}

/* ---------------- 插件双市场页 ---------------- */
function viewMarket() {
  const data = S.data.market;
  if (!data) return loadingCard('正在加载插件市场…');
  const tab = S.marketTab || 'store';
  const native = data.native || [];
  const octo = data.octopus || { items: [], categories: [] };
  const installed = data.installed || [];
  const tabs = [['store', `插件市场（原生 ${native.length} + Octopus ${(octo.items || []).length}）`], ['installed', `已安装插件（${installed.length}）`]]
    .map(([k, l]) => `<button class="small ${tab === k ? '' : 'ghost'}" data-action="market-tab" data-tab="${k}">${l}</button>`).join('');

  let body = '';
  if (tab === 'store') {
    body = `
      <div class="card" style="margin-bottom:14px">
        <div class="row between" style="flex-wrap:wrap;gap:10px">
          <div><b>一键安装插件市场</b><div class="small muted">原生工具离线秒装零权限审批；Octopus 官方包经 SHA-256 强校验后在 VM 沙箱桥中运行，支持官方 MCP 工具与主题包</div></div>
          <button class="small ghost" data-action="market-refresh-online">重新拉取在线目录</button>
        </div>
        <form data-form="market-search" class="row" style="margin-top:10px;flex-wrap:wrap">
          <input name="q" class="grow" placeholder="搜索插件名称、中文功能或标签，如 theme / monitor / git" value="${esc(S.marketQ || '')}"/>
          <button class="small">搜索</button>
        </form>
        ${(octo.categories || []).length ? `<div class="row" style="margin-top:10px;flex-wrap:wrap"><button class="small ${!S.marketCat ? '' : 'ghost'}" data-action="market-cat" data-cat="">全部分类</button>${octo.categories.map((c) => `<button class="small ${S.marketCat === c ? '' : 'ghost'}" data-action="market-cat" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : ''}
        ${octo.error ? `<div class="small" style="margin-top:8px;color:var(--warn)">${esc(octo.error)}</div>` : ''}
      </div>

      <h3>精选原生工具插件（即装即用，免权限审批）</h3>
      <div class="grid stats" style="grid-template-columns:repeat(auto-fill,minmax(280px,1fr));margin:10px 0 22px">
        ${native.map((p) => `<div class="card" style="margin:0">
          <div class="row between"><b>${esc(p.name)}</b>${p.installed ? pill('已安装', 'ok') : pill(p.category, 'accent')}</div>
          <p class="muted small" style="margin:8px 0;min-height:44px">${esc(p.description)}</p>
          <div class="small muted">工具：${(p.tools || []).map((t) => `<span class="mono">${esc(t.name)}</span>`).join(' / ')}</div>
          <div class="row" style="margin-top:10px">
            <button class="small" data-action="market-install" data-id="${esc(p.id)}" data-name="${esc(p.name)}">${p.installed ? '重装 / 升级' : '一键安装'}</button>
            ${p.installed ? `<button class="small ghost" data-action="market-manage" data-id="${esc(p.id)}">调用工具</button>` : ''}
          </div>
        </div>`).join('')}
      </div>

      <h3>Octopus 官方插件市场（在线目录 ${octo.totalUpstream || 0} 个，当前显示 ${(octo.items || []).length} 个）</h3>
      <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(320px,1fr));margin-top:10px">
        ${(octo.items || []).map((p) => {
          const inst = installed.find((x) => x.id === p.id);
          return `<div class="card" style="margin:0">
            <div class="row between"><b>${esc(p.nameZh || p.name)}</b>${v040RiskPill(p.riskLevel)}</div>
            ${p.nameZh ? `<div class="small mono muted">${esc(p.name)}</div>` : ''}
            <p class="muted small" style="margin:8px 0;min-height:56px">${esc((p.descriptionZh || p.description || '').slice(0, 150))}</p>
            <div class="row" style="flex-wrap:wrap;gap:4px">${pill('v' + p.version)} ${pill(p.category)} ${p.downloads ? `<span class="small muted">下载 ${p.downloads}</span>` : ''}</div>
            ${(p.permissions || []).length ? `<div class="small muted" style="margin-top:6px">权限：${esc(p.permissions.slice(0, 5).join(', '))}${p.permissions.length > 5 ? '…' : ''}</div>` : '<div class="small muted" style="margin-top:6px">无特殊权限声明（纯主题或纯界面插件）</div>'}
            <div class="row" style="margin-top:10px">
              <button class="small" data-action="market-install" data-id="${esc(p.id)}" data-name="${esc(p.nameZh || p.name)}">${inst ? '重新安装 / 更新' : '一键安装'}</button>
              ${inst ? `<button class="small ghost" data-action="market-manage" data-id="${esc(p.id)}">工具 / 主题</button>` : ''}
            </div>
          </div>`;
        }).join('') || '<div class="card muted">当前搜索条件下没有匹配的 Octopus 插件。</div>'}
      </div>`;
  } else {
    body = `<div class="card">
      <div class="row between"><h3 style="margin:0">已安装插件运行时</h3><span class="small muted">支持启停、卸载、调用工具与主题应用</span></div>
      <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>插件</th><th>来源 / 版本</th><th>状态</th><th>错误</th><th>操作</th></tr></thead><tbody>
        ${installed.map((p) => `<tr>
          <td><b>${esc(p.name)}</b><div class="mono small muted">${esc(p.id)}</div></td>
          <td class="small">${esc(p.source || '')}<div>v${esc(p.version)}</div></td>
          <td>${p.enabled ? pill('已启用', 'ok') : pill('已停用', '')}</td>
          <td class="small" style="color:var(--err)">${esc((p.lastError || '').slice(0, 80)) || '—'}</td>
          <td><div class="row" style="flex-wrap:wrap">
            <button class="small ${p.enabled ? 'ghost' : ''}" data-action="market-enable" data-id="${esc(p.id)}" data-enabled="${p.enabled ? '0' : '1'}">${p.enabled ? '停用' : '启用'}</button>
            <button class="small ghost" data-action="market-manage" data-id="${esc(p.id)}">工具与主题</button>
            <button class="small danger" data-action="market-remove" data-id="${esc(p.id)}">卸载</button>
          </div></td>
        </tr>`).join('') || '<tr><td colspan="5" class="muted">尚未安装任何插件，前往「插件市场」标签一键安装。</td></tr>'}
      </tbody></table></div>
    </div>`;
  }

  const caps = S.pluginCaps;
  const managePlugin = installed.find((p) => p.id === S.activeCapsPluginId);
  const manageHtml = managePlugin ? `<div class="card" style="margin-top:16px">
    <div class="row between"><h3 style="margin-top:0">管理：${esc(managePlugin.name)}</h3><button class="small ghost" data-action="market-manage-close">收起</button></div>
    ${managePlugin.kind === 'builtin' || managePlugin.manifest?.tools ? `<div class="small muted">内置工具列表：${(managePlugin.manifest.tools || []).join(', ')}</div>` : ''}
    ${(caps?.themes || []).length ? `<h4>插件主题（一键写入外观中心并应用）</h4><div class="row" style="flex-wrap:wrap">${caps.themes.map((t) => `<div class="card" style="margin:0;padding:12px;min-width:200px"><div style="height:32px;border-radius:6px;background:linear-gradient(90deg,${esc(t.swatch.bg)} 45%,${esc(t.swatch.surface)} 45% 75%,${esc(t.swatch.accent)} 75%);border:1px solid var(--border);margin-bottom:8px"></div><b class="small">${esc(t.label)}</b><div style="margin-top:6px"><button class="small" data-action="market-apply-theme" data-id="${esc(managePlugin.id)}" data-key="${esc(t.key)}">一键应用此主题</button></div></div>`).join('')}</div>` : ''}
    ${managePlugin.kind === 'octopus' ? `
      <h4>Octopus 插件可调用的工具 / 命令（共 ${(caps?.tools || []).length} 个 MCP 工具，${(caps?.commands || []).length} 个命令）</h4>
      ${caps?.error ? `<div class="small" style="color:var(--err)">${esc(caps.error)}</div>` : ''}
      <div class="row" style="flex-wrap:wrap;margin-bottom:10px">${(caps?.tools || []).map((t) => `<button class="small ghost" data-action="market-fill-tool" data-tool="${esc(t.id)}" title="${esc(t.description || '')}">MCP: ${esc(t.id)}</button>`).join('')}${(caps?.commands || []).map((c) => `<button class="small ghost" data-action="market-fill-tool" data-tool="command:${esc(c.id)}">命令: ${esc(c.id)}</button>`).join('')}</div>
      <form data-form="market-call-tool" class="col">
        <input type="hidden" name="pluginId" value="${esc(managePlugin.id)}"/>
        <div class="row"><input name="tool" id="mkt-tool-name" class="grow" placeholder="工具 ID，如 octopus.uptime-tls.check；或 command:xxx" value="${esc(S.marketToolName || '')}"/></div>
        <label class="field">调用参数（JSON 对象，默认 {}）<textarea name="argsJson" rows="3" id="mkt-tool-args">${esc(S.marketToolArgs || '{}')}</textarea></label>
        <button class="small">执行工具调用</button>
      </form>
      ${S.marketCallResult !== undefined ? `<pre class="out" style="max-height:320px;overflow:auto;margin-top:10px">${esc(typeof S.marketCallResult === 'string' ? S.marketCallResult : JSON.stringify(S.marketCallResult, null, 2))}</pre>` : ''}
    ` : `
      <h4>调用原生工具（查看下方内置工具函数说明）</h4>
      <form data-form="market-call-tool" class="col">
        <input type="hidden" name="pluginId" value="${esc(managePlugin.id)}"/>
        <input name="tool" id="mkt-tool-name" placeholder="工具名，如 format / stats / sha256" required value="${esc(S.marketToolName || '')}"/>
        <label class="field">参数 JSON<textarea name="argsJson" rows="3">${esc(S.marketToolArgs || '{}')}</textarea></label>
        <button class="small">执行调用</button>
      </form>
      ${S.marketCallResult !== undefined ? `<pre class="out" style="max-height:320px;overflow:auto;margin-top:10px">${esc(typeof S.marketCallResult === 'string' ? S.marketCallResult : JSON.stringify(S.marketCallResult, null, 2))}</pre>` : ''}
    `}
  </div>` : '';

  return `<div class="row between" style="margin-bottom:12px;flex-wrap:wrap"><div><h2 style="margin:0">插件市场与生态</h2><p class="muted small" style="margin:4px 0 0">对齐 Octopus 官方市场与主题生态，同时提供零权限原生工具箱</p></div><button class="small ghost" data-action="nav" data-view="skills">前往工作技能库</button></div>
  <div class="row" style="margin-bottom:14px">${tabs}</div>${body}${manageHtml}`;
}

/* ---------------- GitHub 连接与 Git 工作台页 ---------------- */
function viewGitHub() {
  const gh = S.data.gh || { connected: false };
  const wh = S.data.ghWebhook;
  if (!gh.connected) {
    const mode = S.ghConnectMode || 'pat';
    return `<h2 style="margin:0 0 6px">连接 GitHub</h2><p class="muted small" style="margin:0 0 16px">连接后可管理仓库、Issues、Pull Requests、Actions 与 Releases，克隆代码到安全工作区并支持 GitHub Webhook 触发 BOT</p>
      <div class="grid two">
        <div class="card">
          <div class="row" style="margin-bottom:12px"><button class="small ${mode === 'pat' ? '' : 'ghost'}" data-action="gh-connect-tab" data-mode="pat">Personal Access Token（推荐）</button><button class="small ${mode === 'device' ? '' : 'ghost'}" data-action="gh-connect-tab" data-mode="device">OAuth 设备码登录</button></div>
          ${mode === 'pat' ? `<form data-form="gh-connect-pat" class="col">
            <p class="muted small">支持 Classic Token（repo, workflow, read:org）或 Fine-grained Token。Token 使用主密码派生的密钥库加密存储，绝不落明文。</p>
            <label class="field">GitHub Token<input name="token" type="password" required placeholder="ghp_... 或 github_pat_..."/></label>
            <label class="field">API 地址（GitHub Enterprise 可改）<input name="apiUrl" value="https://api.github.com"/></label>
            <button class="small">验证并加密保存</button>
          </form>` : `<form data-form="gh-device-start" class="col">
            <p class="muted small">通过 GitHub OAuth Device Flow 授权（无需暴露 Token）。需要一个开启了 Device Flow 的 OAuth App Client ID。</p>
            <label class="field">OAuth App Client ID<input name="clientId" placeholder="Ov23li..."/></label>
            <button class="small">获取设备授权码</button>
          </form>`}
          ${S.deviceFlow ? `<div class="card" style="margin-top:14px;background:var(--surface-2)"><div>用户码：<b style="font-size:22px;letter-spacing:2px">${esc(S.deviceFlow.userCode)}</b></div><div class="small" style="margin-top:4px">前往 <a href="${esc(S.deviceFlow.verificationUri)}" target="_blank" rel="noopener">${esc(S.deviceFlow.verificationUri)}</a> 输入上方验证码</div><button class="small" style="margin-top:8px" data-action="gh-device-poll">我已完成授权，立即检查</button></div>` : ''}
        </div>
        <div class="card">
          <h3 style="margin-top:0">GitHub Webhook 自动触发 BOT</h3>
          ${wh ? `<dl class="kv"><dt>接收地址</dt><dd class="mono">${esc(location.origin)}${esc(wh.path)}</dd><dt>Webhook Secret</dt><dd class="mono small">${esc(wh.secret)}</dd></dl><p class="muted small">在 GitHub 仓库 Settings → Webhooks 添加 Payload URL（content type: application/json），填写上方 Secret。X-Hub-Signature-256 HMAC 强制验签。</p>
          <form data-form="gh-webhook-save" class="row"><input name="botId" placeholder="绑定接收事件的 BOT ID（可留空只记录事件）" class="grow" value="${esc(wh.botId || '')}"/><button class="small ghost">保存绑定</button></form>` : ''}
        </div>
      </div>`;
  }

  const acc = gh.account;
  const ov = S.data.ghOverview || {};
  const tab = S.ghSubTab || 'repos';
  const full = S.ghRepoFull || '';
  const tabs = [['repos', '仓库'], ['issues', 'Issues'], ['prs', 'Pull Requests'], ['actions', 'Actions 与 Releases'], ['git', '本地 Git / Worktree']].map(([k, l]) => `<button class="small ${tab === k ? '' : 'ghost'}" data-action="gh-sub-tab" data-tab="${k}">${l}</button>`).join('');

  let body = '';
  if (tab === 'repos') {
    body = `<div class="card">
      <div class="row between" style="flex-wrap:wrap"><form data-form="gh-repo-search" class="row grow"><input name="q" class="grow" placeholder="搜索我的仓库" value="${esc(S.ghRepoSearch || '')}"/><button class="small">搜索</button></form><button class="small ghost" data-action="gh-repo-new-toggle">新建仓库</button></div>
      ${S.ghShowNewRepo ? `<form data-form="gh-repo-create" class="row" style="margin-top:10px;flex-wrap:wrap"><input name="name" placeholder="新仓库名" required/><input name="description" placeholder="描述" class="grow"/><label class="small row" style="flex-direction:row;align-items:center"><input type="checkbox" name="private" value="1"/>私有</label><button class="small">创建</button></form>` : ''}
      <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>仓库</th><th>可见性 / 语言</th><th>默认分支</th><th>说明</th><th>操作</th></tr></thead><tbody>
        ${(S.data.ghRepos || []).map((r) => `<tr><td><a href="${esc(r.htmlUrl)}" target="_blank" rel="noopener">${esc(r.fullName)}</a><div class="small muted">星标 ${r.stars} · 开放 Issue ${r.openIssues}</div></td><td>${r.private ? pill('私有', 'warn') : pill('公开', 'ok')} <span class="small muted">${esc(r.language || '')}</span></td><td class="mono small">${esc(r.defaultBranch)}</td><td class="small">${esc((r.description || '').slice(0, 60))}</td><td><div class="row"><button class="small ghost" data-action="gh-pick-repo" data-full="${esc(r.fullName)}">查看 Issues/PR</button><button class="small" data-action="gh-clone-repo" data-url="${esc(r.cloneUrl)}" data-name="${esc(r.name)}">克隆到工作区</button></div></td></tr>`).join('') || '<tr><td colspan="5" class="muted">没有匹配的仓库</td></tr>'}
      </tbody></table></div>
    </div>`;
  } else if (tab === 'issues' || tab === 'prs') {
    const isIssue = tab === 'issues';
    body = `<div class="card">
      <form data-form="gh-set-repo-full" class="row"><label class="small">当前目标仓库（owner/repo）：</label><input name="full" class="grow" value="${esc(full)}" placeholder="owner/repo" required/><button class="small ghost">切换</button></form>
      <h3>${isIssue ? 'Issues 列表' : 'Pull Requests 列表'} <span class="pill">${(isIssue ? S.ghIssues : S.ghPulls) || [] ? (isIssue ? S.ghIssues : S.ghPulls).length : 0}</span></h3>
      <div class="col">
        ${(isIssue ? S.ghIssues : S.ghPulls || []) && (isIssue ? S.ghIssues : S.ghPulls).length ? (isIssue ? S.ghIssues : S.ghPulls).map((it) => `<div class="card" style="margin:0;background:var(--bg)">
          <div class="row between"><div><b>#${it.number} ${esc(it.title)}</b> ${it.state === 'open' ? pill('open', 'ok') : pill(it.state)}</div><span class="small muted">by ${esc(it.user)}</span></div>
          <div class="row" style="margin-top:8px">${it.htmlUrl ? `<a class="small" href="${esc(it.htmlUrl)}" target="_blank" rel="noopener">在 GitHub 打开</a>` : ''}${!isIssue ? `<button class="small ghost" data-action="gh-pr-merge" data-number="${it.number}">合并 (squash)</button>` : `<button class="small ghost" data-action="gh-issue-close" data-number="${it.number}">关闭 Issue</button>`}</div>
        </div>`).join('') : `<p class="muted small">没有数据（请先选择仓库或检查仓库权限）。</p>`}
      </div>
      <h4 style="margin-bottom:6px">新建 ${isIssue ? 'Issue' : 'Pull Request'}</h4>
      <form data-form="${isIssue ? 'gh-issue-create' : 'gh-pr-create'}" class="col">
        <input name="title" required placeholder="标题"/>
        ${!isIssue ? `<div class="row"><input name="head" placeholder="来源分支 head（如 feature-x）" class="grow"/><input name="base" placeholder="目标分支 base（如 main）" class="grow"/></div>` : ''}
        <textarea name="body" rows="2" placeholder="正文描述"></textarea>
        <button class="small">创建</button>
      </form>
    </div>`;
  } else if (tab === 'actions') {
    body = `<div class="grid two">
      <div class="card"><h3 style="margin-top:0">GitHub Actions 运行记录</h3>
        ${(S.ghActions || []).map((w) => `<div class="list-item row between" style="margin-bottom:8px"><div><b>${esc(w.name)}</b><div class="small muted">${esc(w.displayTitle || '')} · ${esc(w.headBranch || '')}</div></div><div class="row">${pill(w.conclusion || w.status, w.conclusion === 'success' ? 'ok' : w.conclusion ? 'err' : 'warn')}<button class="small ghost" data-action="gh-action-rerun" data-id="${w.id}">重跑</button></div></div>`).join('') || '<p class="muted small">暂无运行记录</p>'}
      </div>
      <div class="card"><h3 style="margin-top:0">Releases 版本发布</h3>
        <form data-form="gh-release-create" class="row" style="margin-bottom:12px;flex-wrap:wrap"><input name="tagName" placeholder="tag，如 v1.0.0" required/><input name="name" placeholder="版本标题" class="grow"/><button class="small">发布</button></form>
        ${(S.ghReleases || []).map((r) => `<div class="list-item row between" style="margin-bottom:6px"><b>${esc(r.tagName)} · ${esc(r.name || '')}</b><a class="small" href="${esc(r.htmlUrl)}" target="_blank" rel="noopener">链接</a></div>`).join('') || '<p class="muted small">暂无 Release</p>'}
      </div>
    </div>`;
  } else {
    body = `<div class="grid two">
      <div class="card">
        <h3 style="margin-top:0">克隆仓库到安全工作区</h3>
        <p class="muted small">默认工作区根目录：<span class="mono">${esc(S.gitRoots?.[0] || '数据目录/workspaces')}</span>（Token 通过 git extraheader 环境变量注入，绝不写入 .git/config）。</p>
        <form data-form="gh-clone" class="col">
          <input name="url" required placeholder="https://github.com/owner/repo.git"/>
          <input name="targetDir" placeholder="本地目录名（可选，默认取仓库名）"/>
          <input name="branch" placeholder="分支名（可选，默认默认分支）"/>
          <button class="small">git clone</button>
        </form>
        ${S.gitLastResult ? `<pre class="out" style="margin-top:10px">${esc(S.gitLastResult)}</pre>` : ''}
      </div>
      <div class="card">
        <h3 style="margin-top:0">本地 Git 状态与提交</h3>
        <form data-form="gh-git-status" class="row"><input name="dir" id="gh-local-dir" class="grow" placeholder="本地仓库绝对路径" value="${esc(S.gitRepoDir || '')}" required/><button class="small">读取状态</button></form>
        ${S.gitStatus ? `<div class="small" style="margin-top:8px">当前分支：<b class="mono">${esc(S.gitStatus.branch || '(detached)')}</b> · 分支列表：${(S.gitStatus.branches || []).join(', ')}</div>
          <div class="small mono" style="margin:8px 0">${(S.gitStatus.changes || []).map((c) => esc(c.code + ' ' + c.path)).join('<br/>') || '工作区干净'}</div>
          <form data-form="gh-git-commit" class="row"><input type="hidden" name="dir" value="${esc(S.gitRepoDir || '')}"/><input name="message" class="grow" placeholder="提交说明" required/><button class="small">add -A 并 commit</button></form>` : ''}
      </div>
    </div>
    <div class="card" style="margin-top:14px">
      <h3 style="margin-top:0">工作区文件浏览与在线编辑</h3>
      <form data-form="gh-browse" class="row"><input name="sub" class="grow" placeholder="相对路径（如 src 或留空查看根目录）" value="${esc(S.browseSub || '')}"/><button class="small ghost">浏览</button></form>
      ${S.fileList ? `<div class="row" style="flex-wrap:wrap;margin:10px 0">${(S.fileList.entries || []).map((e) => e.isDir ? `<button class="small ghost" data-action="gh-browse-dir" data-sub="${esc(e.rel)}">[目录] ${esc(e.name)}</button>` : `<button class="small ghost" data-action="gh-file-open" data-rel="${esc(e.rel)}">${esc(e.name)}</button>`).join('')}</div>` : ''}
      ${S.openFile ? `<div class="small mono" style="margin-bottom:6px">${esc(S.openFile.rel)}</div><textarea id="gh-file-editor" rows="10" style="width:100%" >${esc(S.openFile.content)}</textarea><button class="small" style="margin-top:6px" data-action="gh-file-save">保存文件</button>` : ''}
    </div>`;
  }

  return `<div class="card" style="margin-bottom:14px">
    <div class="row between" style="flex-wrap:wrap"><div class="row"><img src="${esc(acc?.avatarUrl || '/icons/logo.png')}" class="user-avatar" style="width:40px;height:40px" alt=""/><div><b style="font-size:16px">${esc(acc?.login)}</b> <span class="muted small">${esc(acc?.name || '')}</span><div class="row" style="margin-top:4px">${(acc?.scopes || []).map((s) => `<span class="pill">${esc(s)}</span>`).join('')}${ov.rate ? `<span class="small muted">API 额度 ${ov.rate.remaining}/${ov.rate.limit}</span>` : ''}</div></div></div>
      <div class="row"><span class="pill ${ov.error ? 'err' : 'ok'}">${ov.error ? esc(ov.error) : '已连接 GitHub'}</span><button class="small danger" data-action="gh-disconnect">断开连接</button></div></div>
  </div>
  <div class="row" style="margin-bottom:14px;flex-wrap:wrap">${tabs}</div>${body}`;
}

/* ---------------- 动作与表单处理 ---------------- */
async function handleV040Action(action, btn) {
  switch (action) {
    case 'agent-view-tab': S.agentViewTab = btn.dataset.tab; render(); return true;
    case 'agent-install': {
      btn.disabled = true;
      await api(`/api/agents/${encodeURIComponent(btn.dataset.id)}/install`, { method: 'POST', body: {} });
      toast('CLI 安装已在后台启动，稍候点击刷新查看结果', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'agent-preview': {
      const body = { providerId: $('#ag-provider')?.value || undefined, model: $('#ag-model')?.value || undefined };
      const r = await api(`/api/agents/${encodeURIComponent(btn.dataset.id)}/session-preview`, { method: 'POST', body });
      S.agentPreviewId = btn.dataset.id; S.agentPreview = r;
      render(); return true;
    }
    case 'agent-preview-close': S.agentPreviewId = null; S.agentPreview = null; render(); return true;
    case 'agent-quick-run': S.agentRunFormId = btn.dataset.id; render(); return true;
    case 'agent-native-restore': {
      await api(`/api/agents/takeover/${encodeURIComponent(btn.dataset.id)}/restore`, { method: 'POST', body: {} });
      toast('已按快照恢复原配置文件', 'ok');
      await refreshCurrent(false); return true;
    }
    case 'agent-native-restore-all': {
      if (!confirm('确定一键恢复所有处于接管状态的原生配置吗？')) return true;
      await api('/api/agents/takeover/restore-all', { method: 'POST', body: {} });
      toast('全部原生配置已恢复', 'ok');
      await refreshCurrent(false); return true;
    }
    case 'agent-run-view': S.activeRunId = btn.dataset.id; S.activeRunDetail = (await api(`/api/agents/runs/${encodeURIComponent(btn.dataset.id)}`)).run; render(); return true;
    case 'agent-run-stop': await api(`/api/agents/runs/${encodeURIComponent(btn.dataset.id)}/stop`, { method: 'POST', body: {} }); toast('已发送停止信号', 'ok'); await refreshCurrent(false); return true;

    case 'bot-tab': S.botTab = btn.dataset.tab; render(); return true;
    case 'bot-open': {
      S.activeBotId = btn.dataset.id; S.botChatId = null; S.botChats = []; S.botMessages = [];
      const d = await api(`/api/bots/${encodeURIComponent(S.activeBotId)}`);
      S.botChats = d.chats || [];
      if (S.botChats[0]) { S.botChatId = S.botChats[0].id; S.botMessages = (await api(`/api/bots/chats/${S.botChatId}/messages`)).items; }
      render(); return true;
    }
    case 'bot-new-chat': {
      const c = await api(`/api/bots/${encodeURIComponent(btn.dataset.id)}/chats`, { method: 'POST', body: { title: '新会话' } });
      S.botChatId = c.chat.id; S.botChats = [c.chat, ...(S.botChats || [])]; S.botMessages = [];
      render(); return true;
    }
    case 'bot-chat-pick': {
      S.botChatId = btn.dataset.id;
      S.botMessages = (await api(`/api/bots/chats/${encodeURIComponent(S.botChatId)}/messages`)).items;
      render(); return true;
    }
    case 'bot-toggle-pause': {
      await api(`/api/bots/${encodeURIComponent(btn.dataset.id)}`, { method: 'PUT', body: { paused: btn.dataset.paused === '1' } });
      await refreshCurrent(false); return true;
    }
    case 'bot-delete': {
      if (!confirm('确定删除该 BOT（会话记录一并清理，磁盘 SOUL/MEMORY 目录保留备查）？')) return true;
      if (S.activeBotId === btn.dataset.id) S.activeBotId = null;
      await api(`/api/bots/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      await refreshCurrent(false); return true;
    }
    case 'bot-group-open': S.activeGroupId = btn.dataset.id; S.groupMessages = (await api(`/api/bots/chats/gchat_${S.activeGroupId}/messages`)).items; render(); return true;
    case 'bot-group-del': if (!confirm('解散该群组？')) return true; await api(`/api/bots/groups/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' }); if (S.activeGroupId === btn.dataset.id) S.activeGroupId = null; await refreshCurrent(false); return true;
    case 'bot-grant-revoke': await api(`/api/bots/grants/${encodeURIComponent(btn.dataset.id)}/revoke`, { method: 'POST', body: {} }); await refreshCurrent(false); return true;
    case 'bot-rotate-token': { const r = await api(`/api/bots/${encodeURIComponent(btn.dataset.id)}/rotate-webhook-token`, { method: 'POST', body: {} }); S.rotatedTokens = { ...(S.rotatedTokens || {}), [btn.dataset.id]: r.token }; render(); return true; }
    case 'bot-schedule-run': await api(`/api/bots/${encodeURIComponent(btn.dataset.bot)}/run-schedule`, { method: 'POST', body: { scheduleId: btn.dataset.sched } }); toast('定时任务已执行完成', 'ok'); await refreshCurrent(false); return true;

    case 'skill-seed': await api('/api/skill-library/seed', { method: 'POST', body: { id: btn.dataset.id } }); toast('技能已安装到技能库', 'ok'); await refreshCurrent(false); return true;
    case 'skill-seed-all': { const r = await api('/api/skill-library/seed', { method: 'POST', body: {} }); toast(`已安装 ${r.count} 个内置技能`, 'ok'); await refreshCurrent(false); return true; }
    case 'skill-view': S.activeSkillSlug = btn.dataset.slug; S.activeSkillScope = btn.dataset.scope; S.skillDetail = await api(`/api/skill-library/${encodeURIComponent(S.activeSkillSlug)}?scope=${encodeURIComponent(S.activeSkillScope)}`); render(); return true;
    case 'skill-del': if (!confirm('删除该技能？')) return true; await api(`/api/skill-library/${encodeURIComponent(btn.dataset.slug)}`, { method: 'DELETE' }); if (S.activeSkillSlug === btn.dataset.slug) { S.activeSkillSlug = null; S.skillDetail = null; } await refreshCurrent(false); return true;

    case 'market-tab': S.marketTab = btn.dataset.tab; render(); return true;
    case 'market-cat': S.marketCat = btn.dataset.cat; await refreshCurrent(false); return true;
    case 'market-refresh-online': S.data.market = await api('/api/market/plugins?refresh=1'); toast('在线目录已刷新', 'ok'); render(); return true;
    case 'market-install': {
      btn.disabled = true; const old = btn.textContent; btn.textContent = '安装校验中…';
      try {
        const r = await api(`/api/market/plugins/${encodeURIComponent(btn.dataset.id)}/install`, { method: 'POST', body: {} });
        toast(`插件「${btn.dataset.name || btn.dataset.id}」安装成功（v${r.plugin?.version}）`, 'ok');
        S.activeCapsPluginId = r.plugin.id; S.marketTab = S.marketTab || 'store';
        S.pluginCaps = await api(`/api/plugins/${encodeURIComponent(r.plugin.id)}/capabilities`).catch(() => null);
      } finally { btn.disabled = false; btn.textContent = old; }
      await refreshCurrent(false);
      return true;
    }
    case 'market-enable': await api(`/api/plugins/${encodeURIComponent(btn.dataset.id)}/enable`, { method: 'POST', body: { enabled: btn.dataset.enabled === '1' } }); await refreshCurrent(false); return true;
    case 'market-remove': if (!confirm('卸载该插件？')) return true; await api(`/api/plugins/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' }); if (S.activeCapsPluginId === btn.dataset.id) { S.activeCapsPluginId = null; S.pluginCaps = null; } await refreshCurrent(false); return true;
    case 'market-manage': {
      S.activeCapsPluginId = btn.dataset.id; S.marketToolName = ''; S.marketCallResult = undefined;
      S.pluginCaps = await api(`/api/plugins/${encodeURIComponent(S.activeCapsPluginId)}/capabilities`).catch((e) => ({ themes: [], tools: [], commands: [], error: e.message }));
      const p = (S.data.market?.installed || []).find((x) => x.id === btn.dataset.id);
      if (p?.kind === 'builtin') {
        const nativeItem = (S.data.market?.native || []).find((x) => x.id === p.id);
        if (nativeItem?.tools?.[0]) S.marketToolName = nativeItem.tools[0].name;
      }
      render(); return true;
    }
    case 'market-manage-close': S.activeCapsPluginId = null; S.pluginCaps = null; render(); return true;
    case 'market-fill-tool': S.marketToolName = btn.dataset.tool; $('#mkt-tool-name').value = btn.dataset.tool; return true;
    case 'market-apply-theme': {
      const r = await api(`/api/plugins/${encodeURIComponent(btn.dataset.id)}/theme`, { method: 'POST', body: { themeKey: btn.dataset.key, apply: true } });
      S.appearanceTheme = r.themeId;
      await loadPublic(); applyPublic();
      toast(`已应用主题「${r.label}」，所有页面立即生效`, 'ok');
      render(); return true;
    }

    case 'gh-connect-tab': S.ghConnectMode = btn.dataset.mode; render(); return true;
    case 'gh-device-poll': {
      if (!S.deviceFlow) return true;
      const r = await api('/api/github/device/poll', { method: 'POST', body: { deviceCode: S.deviceFlow.deviceCode } });
      if (r.status === 'connected') { S.deviceFlow = null; toast('GitHub OAuth 授权成功并已连接', 'ok'); await refreshCurrent(false); }
      else if (r.status === 'pending') toast('GitHub 尚未确认授权，请在网页输入用户码并同意后重试', 'warn');
      else { toast(r.error || '授权失败', 'err'); S.deviceFlow = null; render(); }
      return true;
    }
    case 'gh-disconnect': await api('/api/github/disconnect', { method: 'POST', body: {} }); S.data.ghRepos = null; toast('已断开 GitHub 连接', 'ok'); await refreshCurrent(false); return true;
    case 'gh-sub-tab': S.ghSubTab = btn.dataset.tab; render(); return true;
    case 'gh-repo-new-toggle': S.ghShowNewRepo = !S.ghShowNewRepo; render(); return true;
    case 'gh-pick-repo': S.ghRepoFull = btn.dataset.full; S.ghSubTab = 'issues'; await refreshCurrent(false); return true;
    case 'gh-clone-repo': {
      const r = await api('/api/github/git/clone', { method: 'POST', body: { url: btn.dataset.url, targetDir: btn.dataset.name } });
      toast(`已克隆到 ${r.dir}`, 'ok'); S.gitRepoDir = r.dir; S.gitLastResult = r.output; S.ghSubTab = 'git';
      S.gitStatus = await api('/api/github/git/status', { method: 'POST', body: { dir: r.dir } });
      render(); return true;
    }
    case 'gh-issue-close': await api(`/api/github/repos/${S.ghRepoFull}/issues/${btn.dataset.number}/close`, { method: 'POST', body: {} }); toast('Issue 已关闭', 'ok'); await refreshCurrent(false); return true;
    case 'gh-pr-merge': if (!confirm('确定以 squash 方式合并此 PR？')) return true; await api(`/api/github/repos/${S.ghRepoFull}/pulls/${btn.dataset.number}/merge`, { method: 'POST', body: { method: 'squash' } }); toast('PR 合并请求已完成', 'ok'); await refreshCurrent(false); return true;
    case 'gh-action-rerun': await api(`/api/github/repos/${S.ghRepoFull}/actions/${btn.dataset.id}/rerun`, { method: 'POST', body: {} }); toast('已触发重跑', 'ok'); return true;
    case 'gh-browse-dir': S.browseSub = btn.dataset.sub; S.fileList = await api(`/api/github/git/files?dir=${encodeURIComponent(S.gitRepoDir || '')}&sub=${encodeURIComponent(S.browseSub)}`); render(); return true;
    case 'gh-file-open': {
      const f = await api(`/api/github/git/file?dir=${encodeURIComponent(S.gitRepoDir || '')}&rel=${encodeURIComponent(btn.dataset.rel)}`);
      S.openFile = f; render(); return true;
    }
    case 'gh-file-save': {
      const content = $('#gh-file-editor')?.value || '';
      await api('/api/github/git/file', { method: 'PUT', body: { dir: S.gitRepoDir || undefined, rel: S.openFile.rel, content } });
      toast('文件已保存', 'ok'); return true;
    }
    default:
      return false;
  }
}

async function handleV040Form(kind, data, form) {
  const multi = (name) => (form ? [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((el) => el.value) : []);
  switch (kind) {
    case 'agent-run': {
      const surface = data.surface || 'cli';
      const run = (await api(`/api/agents/${encodeURIComponent(data.agentId)}/run`, { method: 'POST', body: { prompt: data.prompt, surface, cwd: $('#ag-cwd')?.value || undefined, providerId: $('#ag-provider')?.value || undefined, model: $('#ag-model')?.value || undefined, command: data.command || undefined } })).run;
      S.agentRunFormId = null; S.agentViewTab = 'runs'; S.activeRunId = run.id;
      toast('智能体后台任务已启动', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'agent-native': {
      await api('/api/agents/takeover/native', { method: 'POST', body: { agentId: data.agentId, providerId: data.providerId || undefined, model: data.model, homeDir: data.homeDir || undefined } });
      toast('原生配置已写入，快照已备份', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'bot-create': {
      const b = (await api('/api/bots', { method: 'POST', body: { templateId: data.templateId, name: data.name, agentId: data.agentId || 'builtin', providerId: data.providerId || undefined, model: data.model || undefined, workingDir: data.workingDir || undefined, permissionMode: data.permissionMode, authorizedRoots: String(data.authorizedRoots || '').split('\n').map((s) => s.trim()).filter(Boolean), soul: data.soul || undefined, skills: multi('skills'), allowDelegation: data.allowDelegation === '1' } })).bot;
      toast(`BOT「${b.name}」已创建`, 'ok');
      S.botTab = 'bots'; S.activeBotId = b.id; S.botChatId = null; S.botMessages = [];
      await refreshCurrent(false);
      return true;
    }
    case 'bot-send': {
      const r = await api(`/api/bots/${encodeURIComponent(data.botId)}/messages`, { method: 'POST', body: { text: data.text, chatId: data.chatId || undefined, cwd: data.cwd || undefined } });
      S.botChatId = r.chatId;
      S.botChats = (await api(`/api/bots/${encodeURIComponent(data.botId)}`)).chats;
      S.botMessages = (await api(`/api/bots/chats/${encodeURIComponent(S.botChatId)}/messages`)).items;
      form.reset();
      render();
      return true;
    }
    case 'bot-group-create': {
      await api('/api/bots/groups', { method: 'POST', body: { name: data.name, mode: data.mode, coordinatorId: data.coordinatorId || undefined, memberIds: multi('memberIds'), workingDir: data.workingDir || undefined } });
      toast('群组已创建', 'ok'); await refreshCurrent(false); return true;
    }
    case 'bot-group-send': {
      const r = await api(`/api/bots/groups/${encodeURIComponent(data.groupId)}/message`, { method: 'POST', body: { text: data.text } });
      S.groupMessages = r.messages; toast(`群组已完成 ${r.replies.length} 位成员回复`, 'ok'); render(); return true;
    }
    case 'bot-grant-create': {
      const hrs = Number(data.hours);
      await api('/api/bots/grants', { method: 'POST', body: { sourceBotId: data.sourceBotId, targetBotId: data.targetBotId, scope: data.scope, expiresAt: hrs > 0 ? new Date(Date.now() + hrs * 3600_000).toISOString() : undefined } });
      toast('委派授权已生效', 'ok'); await refreshCurrent(false); return true;
    }
    case 'bot-schedule-add': {
      const b = S.data.bots?.items?.find((x) => x.id === data.botId);
      const list = b?.schedules || [];
      list.push({ type: data.type, intervalMinutes: Number(data.intervalMinutes) || 60, time: data.time || undefined, prompt: data.prompt, enabled: true });
      await api(`/api/bots/${encodeURIComponent(data.botId)}`, { method: 'PUT', body: { schedules: list } });
      toast('定时计划已添加', 'ok'); await refreshCurrent(false); return true;
    }
    case 'bot-channels-save': {
      const b = S.data.bots?.items?.find((x) => x.id === data.botId);
      const channels = {
        webhook: { enabled: data.webhookEnabled === '1' || data.webhookEnabled === 'on' || !!data.webhookEnabled },
        telegram: { enabled: !!data.tgEnabled, botToken: data.tgToken || undefined, allowedChatIds: String(data.tgChats || '').split(',').map((s) => s.trim()).filter(Boolean) },
      };
      await api(`/api/bots/${encodeURIComponent(data.botId)}`, { method: 'PUT', body: { channels } });
      toast('渠道配置已保存', 'ok'); await refreshCurrent(false); return true;
    }
    case 'skill-import': await api('/api/skill-library/import', { method: 'POST', body: { url: data.url, sha256: data.sha256 || undefined } }); toast('技能导入成功', 'ok'); await refreshCurrent(false); return true;
    case 'skill-save': await api('/api/skill-library', { method: 'POST', body: { name: data.name, version: data.version || '1.0.0', description: data.description, body: data.body } }); toast('技能已保存', 'ok'); await refreshCurrent(false); return true;
    case 'skill-sync': {
      const customDirs = String(data.customDirs || '').split('\n').map((s) => s.trim()).filter(Boolean);
      await api(`/api/skill-library/${encodeURIComponent(data.slug)}/sync`, { method: 'POST', body: { targetIds: multi('targetIds'), customDirs, scope: data.scope, projectRoot: data.projectRoot } });
      toast('已原子同步到选中的技能目录', 'ok'); await refreshCurrent(false); return true;
    }
    case 'market-search': S.marketQ = data.q || ''; await refreshCurrent(false); return true;
    case 'market-call-tool': {
      S.marketToolName = data.tool; S.marketToolArgs = data.argsJson;
      const parsed = v040ParseArgs(data.argsJson);
      const r = await api(`/api/plugins/${encodeURIComponent(data.pluginId)}/call`, { method: 'POST', body: { tool: data.tool, input: parsed } }).catch((e) => ({ ok: false, error: e.message }));
      let view = r?.result?.result !== undefined ? r.result.result : (r?.result !== undefined ? r.result : r);
      if (view && typeof view.json === 'string') { try { view = JSON.parse(view.json); } catch { /* 保留原字符串 */ } }
      S.marketCallResult = view;
      render(); return true;
    }
    case 'gh-connect-pat': await api('/api/github/connect/pat', { method: 'POST', body: { token: data.token, apiUrl: data.apiUrl } }); toast('GitHub 连接成功', 'ok'); await refreshCurrent(false); return true;
    case 'gh-device-start': S.deviceFlow = await api('/api/github/device/start', { method: 'POST', body: { clientId: data.clientId } }); toast('设备授权码已生成，请在浏览器中确认', 'ok'); render(); return true;
    case 'gh-webhook-save': await api('/api/github/webhook', { method: 'PUT', body: { botId: data.botId } }); toast('Webhook 绑定已更新', 'ok'); return true;
    case 'gh-repo-search': S.ghRepoSearch = data.q; await refreshCurrent(false); return true;
    case 'gh-repo-create': await api('/api/github/repos', { method: 'POST', body: { name: data.name, description: data.description, private: data.private === '1' || data.private === 'on' } }); S.ghShowNewRepo = false; toast('仓库已创建', 'ok'); await refreshCurrent(false); return true;
    case 'gh-set-repo-full': S.ghRepoFull = String(data.full || '').trim(); await refreshCurrent(false); return true;
    case 'gh-issue-create': await api(`/api/github/repos/${S.ghRepoFull}/issues`, { method: 'POST', body: { title: data.title, body: data.body } }); toast('Issue 已创建', 'ok'); await refreshCurrent(false); return true;
    case 'gh-pr-create': await api(`/api/github/repos/${S.ghRepoFull}/pulls`, { method: 'POST', body: { title: data.title, head: data.head, base: data.base, body: data.body } }); toast('PR 已创建', 'ok'); await refreshCurrent(false); return true;
    case 'gh-release-create': await api(`/api/github/repos/${S.ghRepoFull}/releases`, { method: 'POST', body: { tagName: data.tagName, name: data.name } }); toast('Release 已发布', 'ok'); await refreshCurrent(false); return true;
    case 'gh-clone': {
      const r = await api('/api/github/git/clone', { method: 'POST', body: { url: data.url, targetDir: data.targetDir || undefined, branch: data.branch || undefined } });
      S.gitLastResult = r.output || `已克隆至 ${r.dir}`; S.gitRepoDir = r.dir;
      S.gitStatus = await api('/api/github/git/status', { method: 'POST', body: { dir: r.dir } });
      toast('克隆完成', 'ok'); render(); return true;
    }
    case 'gh-git-status': S.gitRepoDir = data.dir; S.gitStatus = await api('/api/github/git/status', { method: 'POST', body: { dir: data.dir } }); S.fileList = await api(`/api/github/git/files?dir=${encodeURIComponent(data.dir)}`); render(); return true;
    case 'gh-git-commit': { const r = await api('/api/github/git/commit', { method: 'POST', body: { dir: data.dir, message: data.message } }); S.gitStatus = r.status; toast('已提交', 'ok'); render(); return true; }
    case 'gh-browse': S.browseSub = data.sub || ''; S.fileList = await api(`/api/github/git/files?dir=${encodeURIComponent(S.gitRepoDir || '')}&sub=${encodeURIComponent(S.browseSub)}`); render(); return true;
    default:
      return false;
  }
}

handleExtraAction = async function (action, btn) {
  if (await handleV040Action(action, btn)) return true;
  return __prevExtraActionV040 ? __prevExtraActionV040(action, btn) : false;
};
handleExtraForm = async function (kind, data, form) {
  if (await handleV040Form(kind, data, form)) return true;
  return __prevExtraFormV040 ? __prevExtraFormV040(kind, data, form) : false;
};

// 运行中的智能体/安装任务自动刷新（用户正在输入时不打断输入框）
// 表单草稿实时同步，避免后台轮询/异步刷新重绘 DOM 时丢失用户正在编辑的内容
document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (!t || !t.name || !(t.closest && t.closest('form'))) return;
  const f = t.closest('form').dataset.form;
  if (f === 'market-call-tool') {
    if (t.name === 'argsJson') S.marketToolArgs = t.value;
    if (t.name === 'tool') S.marketToolName = t.value;
  }
});

setInterval(() => {
  if (S.gate) return;
  const activeTyping = ['TEXTAREA', 'INPUT'].includes(document.activeElement?.tagName) && !['button', 'checkbox'].includes(document.activeElement?.type || '');
  if (activeTyping) return;
  if (S.view === 'agents') {
    const hasRunning = (S.data.agentRuns || []).some((r) => r.status === 'running') || ((S.data.v040Catalog?.installJobs || []).some((j) => j.status === 'running'));
    if (hasRunning || S.agentViewTab === 'runs') refreshCurrent(true).then(() => render()).catch(() => undefined);
  }
}, 5000);
