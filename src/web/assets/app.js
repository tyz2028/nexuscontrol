/* NexusControl Web 控制台（零构建 Vanilla SPA） */
'use strict';

const S = {
  status: null,
  pub: null,
  lang: 'zh',
  gate: 'login',
  probe: null,
  pendingRecovery: null,
  view: 'overview',
  data: {},
  loaded: {},
  mood: 'idle',
  expandedTask: null,
  evalResult: null,
  translateResult: null,
  promptPreview: null,
  sse: null,
  notifUnread: 0,
  timer: null,
  formMsg: {},
  appearanceTheme: null,
};

const I18N = {
  zh: {
    'nav.overview': '总览', 'nav.tasks': '任务与 Agent', 'nav.models': '模型与协议', 'nav.checkins': '福利聚合',
    'nav.monitor': '监控与定时', 'nav.appearance': '外观中心', 'nav.settings': '设置与安全',
    'login.title': '登录', 'login.password': '主密码', 'login.button': '解锁控制台', 'login.recover': '忘记主密码？使用恢复密钥',
    'common.logout': '退出', 'common.save': '保存', 'common.cancel': '取消', 'common.refresh': '刷新',
    'mood.idle': '空闲', 'mood.working': '执行中', 'mood.thinking': '等待审批', 'mood.error': '异常', 'mood.success': '任务完成',
  },
  en: {
    'nav.overview': 'Overview', 'nav.tasks': 'Tasks & Agents', 'nav.models': 'Models & Protocols', 'nav.checkins': 'Check-ins',
    'nav.monitor': 'Monitor & Jobs', 'nav.appearance': 'Appearance', 'nav.settings': 'Settings & Security',
    'login.title': 'Sign in', 'login.password': 'Master password', 'login.button': 'Unlock console', 'login.recover': 'Forgot password? Use recovery key',
    'common.logout': 'Log out', 'common.save': 'Save', 'common.cancel': 'Cancel', 'common.refresh': 'Refresh',
    'mood.idle': 'Idle', 'mood.working': 'Working', 'mood.thinking': 'Awaiting approval', 'mood.error': 'Error', 'mood.success': 'Done',
  },
};
const t = (k) => I18N[S.lang][k] ?? I18N.zh[k] ?? k;

const ICONS = {
  overview: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>',
  tasks: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h16M4 12h10M4 17h13"/><circle cx="19" cy="12" r="2"/></svg>',
  models: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>',
  checkins: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 10h18"/><path d="M9 15l2 2 4-4"/></svg>',
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 12h4l2-7 4 14 2-7h6"/></svg>',
  appearance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1.4" fill="currentColor"/><circle cx="15" cy="10" r="1.4" fill="currentColor"/><path d="M8.5 15c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1-1.6 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.6-1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>',
};
const NAV = ['overview', 'tasks', 'models', 'checkins', 'monitor', 'appearance', 'settings'];

/* ---------------- 基础工具 ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (b) => (b == null ? '—' : b > 1048576 ? `${(b / 1048576).toFixed(1)} MiB` : `${Math.round(b / 1024)} KiB`);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, opts = {}) {
  const { method = 'GET', body, rawBody, contentType, auth = true, headers = {} } = opts;
  const init = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (auth) init.headers['x-nexus-csrf'] = '1';
  if (rawBody !== undefined) {
    init.body = rawBody;
    if (contentType) init.headers['content-type'] = contentType;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    const e = new Error('网络请求失败，请检查服务是否在线');
    e.status = 0;
    throw e;
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const e = new Error((data && data.error && data.error.message) || `请求失败（HTTP ${res.status}）`);
    e.status = res.status;
    e.code = data && data.error && data.error.code;
    e.data = data;
    throw e;
  }
  return data;
}

function toast(message, type = 'info', ms = 3800) {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, ms);
}

function setMood(mood) {
  S.mood = mood;
  const m = S.pub && S.pub.mascot;
  if (m) {
    for (const id of ['#mascot-main', '#mascot-side']) {
      const img = $(id);
      if (img) img.src = `/api/ui/mascot/${encodeURIComponent(m.id)}/sprite/${mood}?t=${Date.now()}`;
    }
  }
  const lbl = $('#mascot-mood-label');
  if (lbl) lbl.textContent = t(`mood.${mood}`);
}

const STATUS_CLASS = (s) => {
  const u = String(s || '').toUpperCase();
  if (['COMPLETED', 'DELIVERED', 'OK', 'ACTIVE', 'AUTHORIZED'].includes(u)) return 'ok';
  if (['RUNNING', 'RETRYING', 'PENDING', 'AUTO', 'LOADING'].includes(u)) return 'accent';
  if (['FAILED', 'DEAD', 'ERROR', 'DENIED', 'REVOKED', 'UNSUPPORTED'].includes(u)) return 'err';
  if (['SKIPPED', 'CANCELLED', 'BROWSER'].includes(u)) return 'warn';
  return '';
};
const pill = (text, cls) => `<span class="pill ${cls ?? STATUS_CLASS(text)}">${esc(text)}</span>`;

/* ---------------- 公共配置与主题 ---------------- */
async function loadPublic() {
  const pub = await api(`/api/ui/public?t=${Date.now()}`, { auth: false });
  S.pub = pub;
  // 主题 CSS：每个主题一个 <style>，只靠 data-theme 切换
  let style = $('#theme-all');
  if (!style) {
    style = document.createElement('style');
    style.id = 'theme-all';
    document.head.appendChild(style);
  }
  const parts = await Promise.all(pub.themes.map((th) => api(`/api/ui/themes/${encodeURIComponent(th.id)}/css`, { auth: false }).catch(() => '')));
  style.textContent = parts.filter(Boolean).join('\n');
  applyPublic();
}

function applyPublic() {
  const p = S.pub;
  if (!p) return;
  const html = document.documentElement;
  html.dataset.theme = S.appearanceTheme || p.theme;
  html.style.setProperty('--radius', `${p.radius}px`);
  html.style.setProperty('--font-family', p.fontFamily);
  document.body.style.setProperty('--font-family', p.fontFamily);
  document.title = `${p.sidebarName} · 控制台`;
  const bg = $('#bg-layer');
  if (p.backgroundUrl) {
    bg.style.backgroundImage = `url("${p.backgroundUrl}")`;
    document.body.classList.add('has-bg');
  } else {
    bg.style.backgroundImage = '';
    document.body.classList.remove('has-bg');
  }
  // CSS 变量契约：圆角 / 密度
  html.style.setProperty('--radius', `${p.radius}px`);
  if (p.density === 'compact') html.style.setProperty('--density', '0.86');
  else if (p.density === 'cozy') html.style.setProperty('--density', '1.12');
  else html.style.setProperty('--density', '1');
}

/* ---------------- 启动 ---------------- */
async function boot() {
  try {
    await loadPublic();
    S.status = await api('/api/auth/status', { auth: false });
    if (!S.status.initialized) {
      S.gate = 'mode';
    } else {
      try {
        const res = await api('/api/tasks');
        S.data.tasks = res.tasks;
        S.loaded.tasks = true;
        S.gate = null;
        connectSSE();
        await go('overview');
        return;
      } catch {
        S.gate = 'login';
      }
    }
    render();
  } catch (err) {
    $('#app').innerHTML = `<div class="gate"><div class="card gate-card"><h2>无法连接服务</h2><p class="muted">${esc(err.message)}</p><button onclick="location.reload()">重试</button></div></div>`;
  }
}

/* ---------------- 登录 / 初始化页面 ---------------- */
function renderGate() {
  const p = S.pub;
  const mascot = p ? `<img class="gate-mascot" src="/api/ui/mascot/${encodeURIComponent(p.mascot.id)}/sprite/idle" alt="mascot"/>` : '';
  const brand = `<div class="gate-brand">${mascot}<div><h1>${esc(p?.loginTitle ?? 'NexusControl')}</h1><p class="gate-sub">${esc(p?.loginSubtitle ?? '')}</p></div></div>`;

  if (S.pendingRecovery) {
    return `<div class="gate"><div class="card gate-card">${brand}
      <h2>请立即保存恢复密钥</h2>
      <p class="muted small">该恢复密钥只显示这一次。主密码丢失时，它是唯一能解密凭证与备份的凭证；请离线保存，不要与密码放在一起。</p>
      <div class="recovery-box"><div class="recovery-code" id="recovery-code">${esc(S.pendingRecovery)}</div></div>
      <div class="row"><button data-action="recovery-copy" class="ghost">复制</button><button data-action="recovery-continue" class="grow">我已保存，进入控制台</button></div>
    </div></div>`;
  }

  if (S.gate === 'mode') {
    return `<div class="gate"><div class="card gate-card">${brand}
      <h2>选择运行模式</h2>
      <p class="muted small">不会预置任何固定凭据。首次启动必须设置主密码。</p>
      <div class="mode-grid">
        <button class="mode-card" data-action="gate-mode" data-mode="local"><b>本地使用</b><span>嵌入式 SQLite + 本地 PTY + 本地模型网关，核心能力不阉割</span></button>
        <button class="mode-card" data-action="gate-mode" data-mode="remote"><b>连接服务器</b><span>输入已有 NexusControl 服务器地址，先做连通性探测</span></button>
      </div>
      <p class="muted small">数据归属：本地数据不会上传；远程模式不在本地明文缓存敏感数据。</p>
    </div></div>`;
  }

  if (S.gate === 'remote') {
    const probe = S.probe;
    return `<div class="gate"><div class="card gate-card">${brand}
      <h2>连接服务器</h2>
      <form data-form="probe"><label class="field">服务器地址<input name="url" placeholder="https://nexus.example.com" value="${esc(S.probeUrl ?? '')}" required/></label>
      <div class="row" style="margin-top:12px"><button class="grow">开始探测</button><button type="button" class="ghost" data-action="gate-back">返回</button></div></form>
      ${probe ? `<div class="probe-steps" style="margin-top:14px">
        ${probe.steps.map((s) => `<div class="probe-step"><span class="pill ${s.ok ? 'ok' : 'err'}">${s.ok ? '通过' : '失败'}</span><div><b>${esc(s.name)}</b> · ${esc(s.detail)}</div></div>`).join('')}
      </div>
      ${probe.ok ? `<div class="msg ok">探测通过，${S.status?.initialized ? '请输入该服务器的管理员密码登录。' : '目标服务器尚未初始化，请在目标服务器完成首次设置后回到此页登录。'}</div>` : `<div class="msg err">无法连接：<br/>${probe.reasons.map(esc).join('<br/>')}</div>`}` : ''}
      ${probe && probe.ok && S.status?.initialized ? `<form data-form="login" style="margin-top:12px"><label class="field">主密码<input name="password" type="password" autocomplete="current-password" required/></label><button class="grow" style="margin-top:10px;width:100%">登录</button></form>` : ''}
    </div></div>`;
  }

  if (S.gate === 'setup') {
    return `<div class="gate"><div class="card gate-card">${brand}
      <h2>设置主密码</h2>
      <p class="muted small">主密码至少 10 位且同时包含字母与数字，用于派生密钥（Argon2id）并加密所有凭证。系统不保存密码本身。</p>
      <form data-form="setup">
        <label class="field">主密码<input name="password" type="password" autocomplete="new-password" minlength="10" required/></label>
        <label class="field" style="margin-top:10px">确认主密码<input name="confirm" type="password" autocomplete="new-password" minlength="10" required/></label>
        <div class="row" style="margin-top:14px"><button class="grow">初始化并进入</button><button type="button" class="ghost" data-action="gate-back">返回</button></div>
      </form>
    </div></div>`;
  }

  if (S.gate === 'recover') {
    return `<div class="gate"><div class="card gate-card">${brand}
      <h2>使用恢复密钥重置主密码</h2>
      <p class="muted small">重置会生成新的数据密钥并重新加密全部凭证，其他会话将被注销。</p>
      <form data-form="recover">
        <label class="field">恢复密钥<input name="recoveryCode" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" required/></label>
        <label class="field" style="margin-top:10px">新主密码<input name="newPassword" type="password" minlength="10" required/></label>
        <div class="row" style="margin-top:14px"><button class="grow">重置密码</button><button type="button" class="ghost" data-action="gate-back">返回登录</button></div>
      </form>
    </div></div>`;
  }

  return `<div class="gate"><div class="card gate-card">${brand}
    <h2>${t('login.title')}</h2>
    <form data-form="login">
      <label class="field">${t('login.password')}<input name="password" type="password" autocomplete="current-password" required autofocus/></label>
      <button class="grow" style="margin-top:12px;width:100%">${t('login.button')}</button>
    </form>
    <div class="row between" style="margin-top:12px"><button class="ghost small" data-action="gate-recover">${t('login.recover')}</button></div>
    <p class="muted small" style="margin-top:14px">${esc(p?.footerText ?? '')} · 无默认凭据</p>
  </div></div>`;
}

/* ---------------- 主壳 ---------------- */
function shellHTML() {
  const unread = S.notifUnread ? ` <span class="pill accent">${S.notifUnread}</span>` : '';
  const p = S.pub;
  return `<div class="shell">
    <aside class="sidebar">
      <div class="brand"><span class="brand-dot"></span>${esc(p?.sidebarName ?? 'NexusControl')}</div>
      <nav class="nav">${NAV.map((v) => `<button class="nav-item ${S.view === v ? 'active' : ''}" data-action="nav" data-view="${v}">${ICONS[v]}<span>${esc(t(`nav.${v}`))}</span></button>`).join('')}</nav>
      <div class="sidebar-foot">
        <img id="mascot-side" src="/api/ui/mascot/${encodeURIComponent(p?.mascot.id ?? 'nova')}/sprite/${S.mood}" alt=""/>
        <div class="foot-text"><div>${esc(t(`mood.${S.mood}`))}</div><div>${esc(p?.footerText ?? '')}</div></div>
      </div>
    </aside>
    <main class="main">
      <header class="topbar">
        <h1>${esc(t(`nav.${S.view}`))}</h1>
        <span class="pill" id="sse-pill"><span class="dot" id="sse-dot"></span>实时</span>
        <button class="icon-btn" data-action="lang">${S.lang === 'zh' ? 'EN' : '中'}</button>
        <button class="icon-btn" data-action="go-notifications">通知${unread}</button>
        <button class="icon-btn" data-action="logout">${t('common.logout')}</button>
      </header>
      <section class="content">${viewHTML()}</section>
    </main>
    <nav class="tabbar">${NAV.map((v) => `<button class="tab-item ${S.view === v ? 'active' : ''}" data-action="nav" data-view="${v}">${ICONS[v]}<span>${esc(t(`nav.${v}`))}</span></button>`).join('')}</nav>
  </div>`;
}

function viewHTML() {
  switch (S.view) {
    case 'overview': return viewOverview();
    case 'tasks': return viewTasks();
    case 'models': return viewModels();
    case 'checkins': return viewCheckins();
    case 'monitor': return viewMonitor();
    case 'appearance': return viewAppearance();
    case 'settings': return viewSettings();
    default: return '';
  }
}

function loadingCard(text = '加载中…') {
  return `<div class="card"><span class="muted">${esc(text)}</span></div>`;
}

/* ---------------- 总览 ---------------- */
function viewOverview() {
  const m = S.data.metrics;
  const tasks = S.data.tasks || [];
  const p = S.pub;
  const rssMiB = m ? (m.rssBytes / 1048576).toFixed(1) : '—';
  const notif = S.data.notifications;
  return `
    <div class="card" style="display:flex;gap:18px;align-items:center;flex-wrap:wrap">
      <img id="mascot-main" src="/api/ui/mascot/${encodeURIComponent(p?.mascot.id ?? 'nova')}/sprite/${S.mood}" style="width:${Math.min(p?.mascot?.size ?? 96, 128)}px;height:${Math.min(p?.mascot?.size ?? 96, 128)}px" alt="吉祥物"/>
      <div class="grow">
        <h2 style="margin-bottom:4px">控制台状态 · <span id="mascot-mood-label">${esc(t(`mood.${S.mood}`))}</span></h2>
        <p class="muted small" style="margin:0">NexusControl 是控制层，不是渲染层：负责模型路由、多 Agent 编排、权限、监控与生命周期，终端 Agent 保持原生能力。</p>
        <div class="row" style="margin-top:10px">
          <span class="pill ${Number(rssMiB) < 256 ? 'ok' : 'err'}">RSS ${rssMiB} MiB / 目标 200</span>
          <span class="pill accent">${esc(S.status?.mode === 'remote' ? '连接服务器' : '本地模式')}</span>
          <span class="pill">${S.data.settings?.faults?.length ? `故障注入: ${S.data.settings.faults.join(', ')}` : '无故障注入'}</span>
        </div>
      </div>
    </div>
    <div class="grid stats">
      <div class="card stat"><span class="label">运行中任务</span><span class="value">${m?.tasks?.running ?? 0}</span><span class="sub">PENDING ${m?.tasks?.pending ?? 0}</span></div>
      <div class="card stat"><span class="label">已完成 / 失败</span><span class="value">${m?.tasks?.completed ?? 0} <span class="muted" style="font-size:16px">/ ${m?.tasks?.failed ?? 0}</span></span><span class="sub">running 残留 Step ${m?.tasks?.stuckRunning ?? 0}</span></div>
      <div class="card stat"><span class="label">死信通知</span><span class="value">${notif?.deadLetters?.length ?? 0}</span><span class="sub">重试中 ${m?.notifications?.retrying ?? 0}</span></div>
      <div class="card stat"><span class="label">模型供应商</span><span class="value">${S.data.providers?.providers?.length ?? 0}</span><span class="sub">路由 ${S.data.providers?.routes?.length ?? 0} 条</span></div>
    </div>
    <div class="card">
      <h2>快速派发任务</h2>
      <form data-form="boot">
        <label class="field">任务指令<textarea name="instruction" placeholder="例如：为登录页增加键盘导航支持并补充测试" required></textarea></label>
        <div class="row" style="margin-top:10px">
          <label class="field grow">角色路由<select name="role"><option value="">自动（规划→编码→审查）</option><option value="planner">仅规划</option><option value="coder">仅编码</option><option value="reviewer">仅审查</option></select></label>
          <label class="field">思考深度<select name="thinkingDepth"><option value="low">low</option><option value="medium" selected>medium</option><option value="high">high</option></select></label>
          <button style="align-self:flex-end">派发任务</button>
        </div>
      </form>
    </div>
    <div class="card">
      <div class="row between"><h2 style="margin:0">最近任务</h2><button class="ghost small" data-action="nav" data-view="tasks">全部任务</button></div>
      <div style="margin-top:12px">
        ${tasks.length ? tasks.slice(0, 5).map((task) => `<div class="row between" style="padding:8px 0;border-bottom:1px solid var(--border)"><div class="grow"><b>${esc(task.title)}</b><div class="muted small">${esc(task.role ?? 'auto')} · ${fmtTime(task.created_at)}</div></div>${pill(task.status)}</div>`).join('') : `<div class="empty">${esc(p?.emptyStateText ?? '')}</div>`}
      </div>
    </div>`;
}

/* ---------------- 任务与 Agent ---------------- */
function statusSteps(task) {
  const detail = S.data.taskDetails?.[task.id];
  if (!detail) return '';
  return `<div class="steps">${detail.steps.map((s) => `<div class="step"><span class="seq">${s.seq}</span><span class="grow"><b>${esc(s.name)}</b> <span class="muted">· ${esc(s.role ?? '')} · 第 ${s.attempts} 次</span>${s.error ? `<div class="msg err" style="margin-top:4px">${esc(s.error)}</div>` : ''}${s.output && s.status === 'COMPLETED' ? `<div class="muted small" style="margin-top:2px">${esc(String(s.output).slice(0, 150))}</div>` : ''}</span>${pill(s.status)}</div>`).join('')}</div>`;
}

function viewTasks() {
  const tasks = S.data.tasks || [];
  const personas = S.data.personas?.personas || [];
  return `
    <div class="card">
      <h2>Boot 编排器 · 接令 → 拆子任务 → 角色路由 → 结果聚合</h2>
      <form data-form="boot">
        <label class="field">任务指令<textarea name="instruction" placeholder="输入一个开发任务…" required></textarea></label>
        <div class="row" style="margin-top:10px">
          <label class="field grow">角色<select name="role"><option value="">自动（规划→编码→审查）</option><option value="planner">规划</option><option value="coder">编码</option><option value="reviewer">审查</option></select></label>
          <label class="field">思考深度<select name="thinkingDepth"><option value="low">low</option><option value="medium" selected>medium</option><option value="high">high</option></select></label>
          <button style="align-self:flex-end">派发</button>
        </div>
      </form>
      <p class="muted small" style="margin:10px 0 0">步骤持久化为 Task / Run / Step 三层状态机；未配置模型路由时使用本地占位执行并标注 simulated，进程崩溃后重启按 recover_policy 恢复。</p>
    </div>
    <div class="card">
      <div class="row between"><h2 style="margin:0">任务列表</h2><button class="ghost small" data-action="refresh">刷新</button></div>
      <div style="margin-top:12px">
        ${tasks.length ? tasks.map((task) => `<div class="task-card card" style="background:var(--surface-2)">
          <div class="row between"><div class="grow"><b>${esc(task.title)}</b><div class="muted small">${esc(task.role ?? 'auto')} · 幂等键 ${esc(task.idempotency_key ?? '—')} · ${fmtTime(task.created_at)}</div></div>${pill(task.status)}</div>
          ${statusSteps(task)}
          <div class="muted small mono" style="margin-top:6px">${esc(task.id)}</div>
        </div>`).join('') : `<div class="empty">还没有任务，先派发一个吧</div>`}
      </div>
    </div>
    <div class="card">
      <h2>人设系统（五层结构：身份 / 行为 / 能力 / 记忆 / 协作）</h2>
      <div class="grid two">
        ${personas.map((p) => `<div class="card" style="background:var(--surface-2)"><div class="row between"><b>${esc(p.name)}</b>${pill(p.builtin ? '内置' : '自定义', p.builtin ? '' : 'accent')}</div>
          <dl class="kv" style="margin-top:8px"><dt>身份</dt><dd>${esc(p.identity)}</dd><dt>行为</dt><dd>${esc(p.behavior)}</dd><dt>能力</dt><dd>${esc(p.capability)}</dd><dt>记忆</dt><dd>${esc(p.memory)}</dd><dt>协作</dt><dd>${esc(p.collaboration)}</dd></dl>
          <button class="ghost small" style="margin-top:8px" data-action="persona-export" data-id="${esc(p.id)}">导出 JSON</button></div>`).join('')}
      </div>
      <details style="margin-top:14px"><summary style="cursor:pointer;font-weight:600">新增 / 覆盖人设</summary>
        <form data-form="persona" style="margin-top:12px" class="col">
          <div class="row"><label class="field grow">ID<input name="id" placeholder="如 reviewer-2" pattern="[a-z0-9_-]{2,32}" required/></label><label class="field grow">名称<input name="name" required/></label></div>
          <div class="row"><label class="field grow">身份<textarea name="identity" required></textarea></label><label class="field grow">行为<textarea name="behavior" required></textarea></label></div>
          <div class="row"><label class="field grow">能力<textarea name="capability" required></textarea></label><label class="field grow">记忆<textarea name="memory" required></textarea></label></div>
          <label class="field">协作<textarea name="collaboration" required></textarea></label>
          <div class="row"><button>保存人设</button></div>
        </form>
      </details>
    </div>`;
}

/* ---------------- 模型与协议 ---------------- */
function viewModels() {
  const prov = S.data.providers || { providers: [], routes: [] };
  const layers = S.data.prompts?.layers || [];
  const layerOf = (scope, id) => layers.find((l) => l.scope === scope && l.scope_id === id)?.content ?? '';
  const rules = S.data.permissions?.rules || [];
  const providers = prov.providers;
  const tr = S.translateResult;
  const modelOptions = providers.flatMap((p) => JSON.parse(p.models || '[]').map((m) => ({ value: `${p.id}|${m}`, label: `${p.label || p.name} · ${m}` })));
  return `
    <div class="card">
      <h2>模型选择（供应商 · 模型）</h2>
      <div class="row">
        <select id="model-picker" class="grow">
          <option value="">— 请选择供应商与模型 —</option>
          ${modelOptions.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
        </select>
        <button class="ghost small" data-action="model-pick-test">查看选择结果</button>
      </div>
      <p class="muted small" style="margin:8px 0 0">供应商与模型分开展示为“供应商 · 模型”，避免只显示模型名而隐式回落到默认供应商（对照 Octopus #353/#389）。${modelOptions.length ? '' : ' 尚未添加供应商，暂无模型可选。'}</p>
    </div>
    <div class="card">
      <h2>模型供应商（图形化绑定自有账号 · 凭证 AES-256-GCM 加密）</h2>
      <div class="table-wrap"><table><thead><tr><th>名称</th><th>协议</th><th>Base URL</th><th>模型</th><th>状态</th></tr></thead><tbody>
        ${providers.length ? providers.map((p) => `<tr><td><b>${esc(p.name)}</b><div class="muted small">${esc(p.label ?? '')}</div></td><td>${pill(p.protocol, 'accent')}</td><td class="mono small">${esc(p.base_url)}</td><td class="small">${esc(JSON.parse(p.models || '[]').join(', ') || '—')}</td><td>${p.enabled ? pill('启用', 'ok') : pill('停用', '')}</td></tr>`).join('') : `<tr><td colspan="5" class="muted">尚未添加供应商</td></tr>`}
      </tbody></table></div>
      <form data-form="provider" class="col" style="margin-top:14px">
        <div class="row"><label class="field grow">名称<input name="name" placeholder="deepseek" required/></label><label class="field grow">显示名<input name="label" placeholder="DeepSeek 官方" required/></label>
          <label class="field">协议<select name="protocol"><option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic</option><option value="ollama">Ollama</option></select></label></div>
        <div class="row"><label class="field grow">Base URL<input name="baseUrl" placeholder="https://api.deepseek.com/v1 或 https://api.deepseek.com" required/></label><label class="field grow">模型（逗号分隔）<input name="models" placeholder="deepseek-chat, deepseek-reasoner" required/></label></div>
        <label class="field">API Key（仅服务端加密存储，不回显）<input name="apiKey" type="password" autocomplete="off" placeholder="sk-…"/></label>
        <div class="row"><button>添加供应商</button></div>
      </form>
      <p class="muted small" style="margin-top:8px">协议翻译网关：Claude Code 走 OpenAI 模型、Codex 走 DeepSeek 时由服务端统一转换请求/响应格式（openai ↔ anthropic ↔ ollama）。</p>
    </div>

    <div class="card">
      <h2>模型路由表（按任务类型 / Agent 角色 / 默认优先级）</h2>
      <div class="table-wrap"><table><thead><tr><th>匹配类型</th><th>匹配值</th><th>供应商</th><th>模型</th><th>优先级</th></tr></thead><tbody>
        ${prov.routes.length ? prov.routes.map((r) => `<tr><td>${pill(r.match_kind, 'accent')}</td><td>${esc(r.match_value)}</td><td>${esc(r.provider_id)}</td><td>${esc(r.model)}</td><td>${r.priority}</td></tr>`).join('') : `<tr><td colspan="5" class="muted">没有路由规则；对话请求将返回“未找到可用模型路由”</td></tr>`}
      </tbody></table></div>
      <form data-form="route" class="row" style="margin-top:14px">
        <label class="field grow">匹配类型<select name="matchKind"><option value="default">default（兜底）</option><option value="role">role（角色）</option><option value="task">task（任务类型）</option></select></label>
        <label class="field grow">匹配值<input name="matchValue" placeholder="* 或 coder / coding"/></label>
        <label class="field grow">供应商<select name="providerId">${providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} · ${esc(p.protocol)}</option>`).join('')}</select></label>
        <label class="field grow">模型<input name="model" placeholder="deepseek-chat" required/></label>
        <button style="align-self:flex-end">保存路由</button>
      </form>
    </div>

    <div class="card">
      <h2>系统提示词三层继承（模型级 → 账户级 → 会话级）</h2>
      <p class="muted small" style="margin-top:-6px">合并顺序固定为 model → account → session；缺失层自动跳过，损坏层跳过并给出 warning。支持变量 {{CURRENT_DATE}}、{{USER_NAME}}、{{USER_GROUPS}}。</p>
      <div class="grid two" style="margin-top:12px">
        <div class="card" style="background:var(--surface-2)"><label class="field">模型级（管理员锁定，modelId）<input id="prompt-model-id" value="default" style="margin-bottom:8px"/><textarea id="prompt-model" placeholder="对所有账户生效的基础指令…">${esc(layerOf('model', 'default'))}</textarea></label><button class="small" style="margin-top:8px" data-action="prompt-save" data-scope="model">保存模型级</button></div>
        <div class="card" style="background:var(--surface-2)"><label class="field">账户级（用户默认，userId=1）<textarea id="prompt-account" placeholder="个人默认偏好…">${esc(layerOf('account', '1'))}</textarea></label><button class="small" style="margin-top:8px" data-action="prompt-save" data-scope="account">保存账户级</button></div>
        <div class="card" style="background:var(--surface-2)"><label class="field">会话级（临时覆盖，sessionId）<input id="prompt-session-id" placeholder="会话 ID（可留空）" style="margin-bottom:8px"/><textarea id="prompt-session" placeholder="本次会话的临时补充…"></textarea></label><button class="small" style="margin-top:8px" data-action="prompt-save" data-scope="session">保存会话级</button></div>
        <div class="card" style="background:var(--surface-2)"><b>合并预览</b><div class="row" style="margin-top:8px"><button class="small ghost" data-action="prompt-preview">重新合并</button></div>${S.promptPreview ? `<div class="msg ${S.promptPreview.warnings?.length ? 'warn' : 'ok'}" style="margin-top:8px">${S.promptPreview.warnings?.length ? esc(S.promptPreview.warnings.join('；')) : `已合并 ${S.promptPreview.used.length} 层`}</div><pre class="out">${esc(S.promptPreview.text || '（空）')}</pre>` : ''}</div>
      </div>
    </div>

    <div class="card">
      <h2>一键翻译（回复工具栏形态：追加译文，不替换原文）</h2>
      <form data-form="translate" class="col">
        <label class="field">原文<textarea name="text" placeholder="Paste a model reply here…" required></textarea></label>
        <div class="row">
          <label class="field grow">目标语言<input name="targetLang" value="zh" required/></label>
          <label class="field grow">模式<select name="mode"><option value="normal">普通翻译</option><option value="back">回译校验</option></select></label>
          <button style="align-self:flex-end">翻译</button>
        </div>
      </form>
      ${tr ? `<div style="margin-top:12px">${tr.ok ? `<div class="msg ok">翻译成功 · ${esc(tr.targetLang)} · 后端 ${esc(tr.provider)}</div>${tr.translated ? `<pre class="out">${esc(tr.translated)}</pre>` : ''}${tr.backTranslation ? `<div class="muted small" style="margin-top:8px">回译校验：</div><pre class="out">${esc(tr.backTranslation)}</pre>` : ''}` : `<div class="msg warn">${esc(tr.error || '翻译不可用')}</div><div class="muted small" style="margin-top:6px">以下为原文（未替换）：</div><pre class="out">${esc(tr.original)}</pre>`}</div>` : ''}
    </div>

    <div class="card">
      <h2>三维权限矩阵（Agent × 模型提供商 × 能力）</h2>
      <div class="table-wrap"><table><thead><tr><th>Agent</th><th>提供商</th><th>思考深度</th><th>外部服务</th><th>预算上限</th></tr></thead><tbody>
        ${rules.length ? rules.map((r) => `<tr><td><b>${esc(r.agent)}</b></td><td>${esc(r.provider_id ?? '*')}</td><td>${esc((r.caps.thinking_depth || []).join(', ') || '—')}</td><td>${esc((r.caps.external_services || []).join(', ') || '—')}</td><td>${r.caps.budget_usd != null ? '$' + r.caps.budget_usd : '—'}</td></tr>`).join('') : `<tr><td colspan="5" class="muted">暂无规则。默认拒绝：未声明的调用返回 403。</td></tr>`}
      </tbody></table></div>
      <form data-form="permission" class="row" style="margin-top:14px">
        <label class="field">Agent<input name="agent" placeholder="assistant / coder" required/></label>
        <label class="field">提供商<select name="providerId"><option value="">* 全部</option>${providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
        <label class="field">思考深度<select name="thinking"><option value="low,medium,high">全部</option><option value="low,medium">low,medium</option><option value="low">仅 low</option><option value="">不允许</option></select></label>
        <label class="field">外部服务<input name="external" placeholder="* 或 github,email"/></label>
        <label class="field">预算上限 USD<input name="budget" type="number" step="0.01" min="0" placeholder="可选"/></label>
        <button style="align-self:flex-end">保存规则</button>
      </form>
    </div>`;
}

/* ---------------- 福利聚合 ---------------- */
function viewCheckins() {
  const items = S.data.checkins?.items || [];
  const tz = S.data.checkins?.timezone || 'Asia/Shanghai';
  return `
    <div class="card">
      <div class="row between"><h2 style="margin:0">福利聚合 · 每日额度与有效期</h2><button data-action="checkin-all">一键领取可自动项</button></div>
      <p class="muted small" style="margin:8px 0 0">降级顺序：官方 API（自动）→ 浏览器接管（阶段 3 就绪后启用）→ 标记“不支持自动领取”并说明原因。时区：${esc(tz)}（用户时区，配置在设置中，Cron / 福利时效 / {{CURRENT_DATE}} 均按此计算）。</p>
      <div class="grid two" style="margin-top:14px">
        ${items.length ? items.map((c) => `<div class="card" style="background:var(--surface-2)">
          <div class="row between"><b>${esc(c.name)}</b>${pill(c.bucketLabel, c.bucket === 'expired' ? 'err' : c.bucket === 'today' ? 'warn' : 'ok')}</div>
          <dl class="kv" style="margin-top:8px"><dt>每日额度</dt><dd>${esc(c.daily_quota)}</dd><dt>有效期至</dt><dd>${fmtTime(c.expires_at)}</dd><dt>领取方式</dt><dd>${esc(c.claimMode === 'auto' ? '官方 API 自动' : c.claimMode === 'browser' ? '浏览器接管（降级手动）' : '不支持自动领取')}</dd><dt>今日状态</dt><dd>${c.claimedToday ? '已领取' : '待领取'}</dd><dt>说明</dt><dd class="muted">${esc(c.note)}</dd></dl>
          <button class="small" style="margin-top:10px" data-action="checkin-claim" data-id="${esc(c.id)}" ${c.claimedToday || c.claimMode !== 'auto' ? 'disabled' : ''}>${c.claimMode === 'auto' ? (c.claimedToday ? '今日已领取' : '立即领取') : c.claimMode === 'browser' ? '需浏览器接管' : '不支持自动领取'}</button>
        </div>`).join('') : loadingCard()}
      </div>
    </div>`;
}

/* ---------------- 监控与定时任务 ---------------- */
function viewMonitor() {
  const m = S.data.metrics;
  const jobs = S.data.jobs?.jobs || [];
  return `
    <div class="grid stats">
      <div class="card stat"><span class="label">控制台 RSS</span><span class="value">${m ? (m.rssBytes / 1048576).toFixed(1) : '—'} <span class="small muted">MiB</span></span><span class="sub">阈值 256 MiB · 目标 200 MiB</span></div>
      <div class="card stat"><span class="label">系统 CPU</span><span class="value">${m?.cpu?.systemPct ?? '—'}%</span><span class="sub">${m?.cpu?.count ?? '—'} 核 · load ${m?.cpu?.load1?.toFixed(2) ?? '—'}</span></div>
      <div class="card stat"><span class="label">内存 / 磁盘</span><span class="value">${m?.memory?.usedPct ?? '—'}% <span class="small muted">/ ${m?.disk?.usedPct ?? '—'}%</span></span><span class="sub">堆 ${m ? fmtBytes(m.heapUsedBytes) : '—'} · DB ${m ? fmtBytes(m.dbSizeBytes) : '—'}</span></div>
      <div class="card stat"><span class="label">任务健康</span><span class="value">${m?.tasks?.running ?? 0} <span class="small muted">running</span></span><span class="sub">running 残留 Step ${m?.tasks?.stuckRunning ?? 0} · 失败 ${m?.tasks?.failed ?? 0}</span></div>
    </div>
    <div class="card">
      <h2>监控集成边界</h2>
      <p class="muted small" style="margin:0">控制台只做展示与告警联动，不重造采集栈：生产环境按 Beszel/Netdata 的指标口径（CPU/内存/磁盘/网络/容器/GPU）嵌入其采集器或只读 API/MCP。当前为进程内轻量采集，覆盖 RSS/CPU/内存/磁盘/任务/通知。</p>
    </div>
    <div class="card">
      <div class="row between"><h2 style="margin:0">定时任务（采集 → 分析 → 汇总 → 通知 → 归档）</h2><button class="ghost small" data-action="refresh">刷新</button></div>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>名称</th><th>类型</th><th>调度</th><th>时区</th><th>下次执行</th><th>状态</th><th>操作</th></tr></thead><tbody>
        ${jobs.length ? jobs.map((j) => `<tr><td><b>${esc(j.name)}</b></td><td>${esc(j.kind)}</td><td class="mono small">${esc(j.schedule)}</td><td>${esc(j.timezone)}</td><td class="small">${fmtTime(j.next_run_at)}</td><td>${pill(j.status)} ${j.enabled ? '' : pill('停用', '')}</td><td><div class="row"><button class="small ghost" data-action="job-run" data-id="${esc(j.id)}">立即运行</button><button class="small ghost" data-action="job-toggle" data-id="${esc(j.id)}" data-enabled="${j.enabled ? '0' : '1'}">${j.enabled ? '停用' : '启用'}</button><button class="small danger" data-action="job-del" data-id="${esc(j.id)}">删除</button></div></td></tr>`).join('') : `<tr><td colspan="7" class="muted">暂无定时任务</td></tr>`}
      </tbody></table></div>
      <form data-form="job" class="row" style="margin-top:14px">
        <label class="field grow">名称<input name="name" placeholder="每日巡检" required/></label>
        <label class="field">类型<select name="kind"><option value="interval">固定间隔</option><option value="daily">每天</option><option value="once">单次</option></select></label>
        <label class="field grow">调度<input name="schedule" placeholder="秒数 / HH:MM / ISO 时间" required/></label>
        <label class="field">时区<input name="timezone" value="Asia/Shanghai"/></label>
        <button style="align-self:flex-end">添加任务</button>
      </form>
      <p class="muted small" style="margin-top:8px">Cron/时区语义：调度时间按“用户时区”解释（默认 Asia/Shanghai），跨 DST 由每次计算时的时区偏移自然处理；服务器时区仅影响日志时间戳（UTC）。</p>
    </div>`;
}

/* ---------------- 外观中心 ---------------- */
function viewAppearance() {
  const c = S.data.uiConfig?.config;
  const themes = S.data.uiConfig?.themes || [];
  const mascots = S.data.uiConfig?.mascots || [];
  const p = S.pub;
  if (!c) return loadingCard();
  const activeTheme = S.appearanceTheme || c.theme;
  return `
    <div class="card">
      <h2>主题（CSS 变量契约：--bg / --surface / --accent / --text / --radius / --font-family）</h2>
      <p class="muted small" style="margin-top:-6px">切换只改 html[data-theme]，不刷新页面。</p>
      <div class="theme-grid" style="margin-top:12px">
        ${themes.map((th) => `<button class="theme-card ${activeTheme === th.id ? 'active' : ''}" data-action="theme-pick" data-id="${esc(th.id)}"><div class="theme-swatch" style="background:${themeSwatch(th.id)}"></div><b>${esc(th.label)}</b><div class="muted small">${esc(th.description)}</div></button>`).join('')}
      </div>
    </div>
    <div class="card">
      <h2>背景图与文案</h2>
      <div class="row">
        <div class="grow">${p?.backgroundUrl ? `<img class="bg-thumb" src="${esc(p.backgroundUrl)}" alt="background"/>` : `<div class="empty">未设置背景图</div>`}</div>
        <div class="col grow">
          <input type="file" id="bg-file" accept="image/jpeg,image/png,image/webp,image/gif"/>
          <div class="row"><button class="ghost small" data-action="bg-upload">上传背景</button><button class="ghost small" data-action="bg-reset">移除背景</button></div>
          <span class="muted small">jpg/png/webp/gif ≤5MB，服务端做魔数校验，sha256 文件名防缓存。</span>
        </div>
      </div>
      <form data-form="appearance" class="col" style="margin-top:14px">
        <div class="row"><label class="field grow">登录页标题<input name="loginTitle" value="${esc(c.loginTitle)}"/></label><label class="field grow">登录页副标题<input name="loginSubtitle" value="${esc(c.loginSubtitle)}"/></label></div>
        <div class="row"><label class="field grow">侧边栏应用名<input name="sidebarName" value="${esc(c.sidebarName)}"/></label><label class="field grow">页脚文字<input name="footerText" value="${esc(c.footerText)}"/></label></div>
        <label class="field">空状态提示语<input name="emptyStateText" value="${esc(c.emptyStateText)}"/></label>
        <div class="row"><label class="field grow">布局密度<select name="density"><option value="compact" ${c.density === 'compact' ? 'selected' : ''}>紧凑</option><option value="standard" ${c.density === 'standard' ? 'selected' : ''}>标准</option><option value="cozy" ${c.density === 'cozy' ? 'selected' : ''}>宽松</option></select></label>
          <label class="field grow">圆角（px）<input name="radius" type="number" min="0" max="32" value="${c.radius}"/></label>
          <label class="field grow">字体<input name="fontFamily" value="${esc(c.fontFamily)}"/></label></div>
        <div class="row"><button>保存外观设置</button></div>
      </form>
    </div>
    <div class="card">
      <h2>吉祥物（五态：idle / working / thinking / error / success）</h2>
      <p class="muted small" style="margin-top:-6px">情绪映射：会话空闲→idle，Agent 执行中→working，等待审批→thinking，报错→error，任务完成→success。吉祥物出现在登录页、侧边栏底部、空状态、任务完成弹窗与告警通知。</p>
      <div class="mascot-preview" style="margin-top:12px">
        <img id="mascot-main" src="/api/ui/mascot/${encodeURIComponent(c.mascot.id)}/sprite/${S.mood}" style="width:${c.mascot.size}px;height:${c.mascot.size}px" alt="mascot"/>
        <div class="col">
          <div class="mood-row">${['idle', 'working', 'thinking', 'error', 'success'].map((m) => `<button class="small" data-action="mascot-mood" data-state="${m}">${esc(t(`mood.${m}`))}</button>`).join('')}</div>
          <span class="muted small">点击按钮切换情绪预览（也用于验证状态映射）</span>
        </div>
      </div>
      <form data-form="mascot" class="row" style="margin-top:14px">
        <label class="field grow">吉祥物<select name="id">${mascots.map((m) => `<option value="${esc(m.id)}" ${m.id === c.mascot.id ? 'selected' : ''}>${esc(m.name)}${m.builtin ? '（内置）' : ''}</option>`).join('')}</select></label>
        <label class="field">大小（px）<input name="size" type="number" min="32" max="240" value="${c.mascot.size}"/></label>
        <label class="field">显示<select name="enabled"><option value="1" ${c.mascot.enabled ? 'selected' : ''}>开启</option><option value="0" ${!c.mascot.enabled ? 'selected' : ''}>关闭</option></select></label>
        <button style="align-self:flex-end">应用吉祥物</button>
      </form>
      <div class="row" style="margin-top:12px"><input type="file" id="mascot-file" accept="application/json" class="grow"/><button class="ghost small" data-action="mascot-upload">上传自定义吉祥物包（JSON）</button></div>
      <span class="muted small">包格式：{manifest:{id,name}, sprites:{idle,working,thinking,error,success:{type:'svg'|'image',data}}}；服务端校验 manifest、SVG 净化、图片魔数与大小，失败拒绝加载并回退默认。</span>
    </div>`;
}

function themeSwatch(id) {
  const map = {
    dark: 'linear-gradient(135deg,#0b0f17,#1a2333 60%,#4f8cff)',
    midnight: 'linear-gradient(135deg,#0e0a1c,#241a42 60%,#a78bfa)',
    forest: 'linear-gradient(135deg,#08130f,#163026 60%,#34d399)',
    light: 'linear-gradient(135deg,#f4f6fb,#dbe4f5 60%,#2563eb)',
  };
  return map[id] || 'linear-gradient(135deg,#1a2333,#4f8cff)';
}

/* ---------------- 设置与安全 ---------------- */
function viewSettings() {
  const ov = S.data.overview;
  const backups = S.data.backups?.backups || [];
  const notif = S.data.notifications;
  const audit = S.data.audit?.items || [];
  const devices = S.data.devices;
  return `
    <div class="card">
      <h2>主密码与 re-key（Argon2id · memory=64MiB · time=3 · parallelism=4）</h2>
      <p class="muted small" style="margin-top:-6px">改密会生成新的数据密钥并重新加密全部已存凭证，旧密文失效。目标耗时 &lt; 5s。</p>
      <form data-form="change-pw" class="row">
        <label class="field grow">当前主密码<input name="oldPassword" type="password" autocomplete="current-password" required/></label>
        <label class="field grow">新主密码<input name="newPassword" type="password" autocomplete="new-password" minlength="10" required/></label>
        <button style="align-self:flex-end">修改并重新加密</button>
      </form>
      <div class="msg warn" style="margin-top:10px">主密码丢失且无恢复密钥时，凭证密文不可恢复（无后门）。请离线保存初始化/改密时生成的恢复密钥。</div>
    </div>
    <div class="card">
      <h2>终端设备授权（OAuth 2.0 Device Grant 风格）</h2>
      <p class="muted small" style="margin-top:-6px">终端请求 /api/device/code 获得 user_code 后在此批准；授权令牌加密存储并绑定权限矩阵，可随时吊销。</p>
      <form data-form="device-approve" class="row"><label class="field grow">用户码<input name="userCode" placeholder="XXXX-XXXX" required/></label><button style="align-self:flex-end">批准授权</button></form>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>客户端</th><th>状态</th><th>创建</th><th>操作</th></tr></thead><tbody>
        ${(devices?.devices || []).length ? devices.devices.map((d) => `<tr><td>${esc(d.client_name)}</td><td>${pill(String(d.status).toUpperCase())}</td><td class="small">${fmtTime(d.created_at)}</td><td><button class="small danger" data-action="device-revoke" data-id="${esc(d.id)}">吊销</button></td></tr>`).join('') : `<tr><td colspan="4" class="muted">暂无设备授权记录</td></tr>`}
      </tbody></table></div>
      <button class="ghost small" style="margin-top:10px" data-action="revoke-sessions">注销其他全部会话</button>
    </div>
    <div class="card">
      <h2>备份与恢复（SQLite VACUUM INTO 一致性快照）</h2>
      <div class="row"><button data-action="backup-create">立即创建备份</button><span class="muted small">恢复需要重新输入该备份的主密码；不匹配时显式拒绝并给出指引，现有数据不会被改动。</span></div>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>时间</th><th>类型</th><th>大小</th><th>schema</th><th>校验</th><th>操作</th></tr></thead><tbody>
        ${backups.length ? backups.map((b) => `<tr><td class="small">${fmtTime(b.created_at)}</td><td>${esc(b.kind)}</td><td>${fmtBytes(b.size)}</td><td>v${b.schema_version}</td><td>${b.ok ? pill('通过', 'ok') : pill('失败', 'err')}</td><td><button class="small ghost" data-action="backup-pick" data-file="${esc(b.path)}">选择恢复</button></td></tr>`).join('') : `<tr><td colspan="6" class="muted">尚未创建备份</td></tr>`}
      </tbody></table></div>
      <form data-form="restore" class="row" style="margin-top:12px" id="restore-form">
        <label class="field grow">备份文件路径<input name="file" id="restore-file" placeholder="点击上方“选择恢复”自动填入" required/></label>
        <label class="field grow">该备份的主密码<input name="password" type="password" required/></label>
        <button class="danger" style="align-self:flex-end">执行恢复</button>
      </form>
    </div>
    <div class="card">
      <h2>通知与死信队列（at-least-once · 退避 1m/5m/30m · 超 3 次进死信）</h2>
      <form data-form="notif-test" class="row">
        <label class="field grow">渠道<select name="channel">${(notif?.channels || ['inapp']).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select></label>
        <label class="field grow">标题<input name="title" value="测试通知"/></label>
        <button style="align-self:flex-end">发送测试通知</button>
      </form>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>标题</th><th>渠道</th><th>尝试</th><th>状态</th><th>错误</th></tr></thead><tbody>
        ${(notif?.items || []).slice(0, 8).map((n) => `<tr><td>${esc(n.title)}</td><td>${esc(n.channel)}</td><td>${n.attempts}</td><td>${pill(String(n.status).toUpperCase())}</td><td class="small muted">${esc(n.last_error ?? '')}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">暂无通知</td></tr>`}
      </tbody></table></div>
      ${(notif?.deadLetters || []).length ? `<h3 style="margin-top:14px">死信队列</h3><div class="table-wrap"><table><thead><tr><th>通知 ID</th><th>渠道</th><th>失败时间</th><th>重投</th></tr></thead><tbody>${notif.deadLetters.map((d) => `<tr><td class="mono small">${esc(d.notification_id)}</td><td>${esc(d.channel)}</td><td class="small">${fmtTime(d.failed_at)}</td><td><button class="small ghost" data-action="dead-replay" data-id="${esc(d.id)}">重投</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    </div>
    <div class="card">
      <h2>系统与网络</h2>
      <form data-form="settings-general" class="row">
        <label class="field grow">用户时区<input name="timezone" value="${esc(ov?.timezone ?? 'Asia/Shanghai')}"/></label>
        <label class="field grow">Webhook 转发地址<input name="webhookUrl" value="${esc(ov?.webhookUrl ?? '')}" placeholder="https://…"/></label>
        <button style="align-self:flex-end">保存</button>
      </form>
      <dl class="kv" style="margin-top:12px">
        <dt>Webhook 签名密钥</dt><dd class="mono">${esc(ov?.webhookSecret ?? '—')}</dd>
        <dt>数据目录</dt><dd class="mono">${esc(ov?.dataDir ?? '—')}</dd>
        <dt>绑定地址</dt><dd class="mono">${esc(ov?.bind ?? '—')}:${esc(String(S.status?.config?.port ?? ''))}</dd>
        <dt>翻译后端</dt><dd>${ov?.translateBackendConfigured ? '已配置（LibreTranslate 兼容）' : '未配置（翻译降级为显示原文）'}</dd>
        <dt>故障注入</dt><dd>${ov?.faults?.length ? esc(ov.faults.join(', ')) : '无'}</dd>
      </dl>
    </div>
    <div class="card">
      <div class="row between"><h2 style="margin:0">审计日志</h2><button class="ghost small" data-action="refresh">刷新</button></div>
      <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>结果</th><th>资源</th></tr></thead><tbody>
        ${audit.length ? audit.slice(0, 25).map((a) => `<tr><td class="small">${fmtTime(a.ts)}</td><td>${esc(a.actor)}</td><td class="mono small">${esc(a.action)}</td><td>${pill(a.outcome === 'ok' ? 'OK' : a.outcome.toUpperCase(), a.outcome === 'ok' ? 'ok' : 'err')}</td><td class="small muted">${esc(a.resource ?? '')}</td></tr>`).join('') : `<tr><td colspan="5" class="muted">暂无审计记录</td></tr>`}
      </tbody></table></div>
    </div>`;
}

/* ---------------- 渲染与视图数据加载 ---------------- */
function render() {
  const app = $('#app');
  if (S.gate) {
    app.innerHTML = renderGate();
    return;
  }
  app.innerHTML = shellHTML();
  afterRender();
}

let lastTaskRefresh = 0;
async function refreshCurrent(silent = false) {
  if (S.gate) return;
  const v = S.view;
  try {
    if (v === 'overview') {
      const [metrics, tasks, notifications, providers, settings] = await Promise.all([api('/api/system/metrics'), api('/api/tasks'), api('/api/notifications'), api('/api/providers'), api('/api/settings/overview')]);
      S.data.metrics = metrics; S.data.tasks = tasks.tasks; S.data.notifications = notifications; S.data.providers = providers; S.data.settings = settings;
    } else if (v === 'tasks') {
      const [tasks, personas] = await Promise.all([api('/api/tasks'), api('/api/personas')]);
      S.data.tasks = tasks.tasks; S.data.personas = personas;
      const detail = {};
      await Promise.all(tasks.tasks.slice(0, 10).map(async (t) => { try { detail[t.id] = await api(`/api/tasks/${t.id}`); } catch { /* ignore */ } }));
      S.data.taskDetails = detail;
    } else if (v === 'models') {
      const [providers, prompts, permissions] = await Promise.all([api('/api/providers'), api('/api/prompts'), api('/api/permissions')]);
      S.data.providers = providers; S.data.prompts = prompts; S.data.permissions = permissions;
    } else if (v === 'checkins') {
      S.data.checkins = await api('/api/checkins');
    } else if (v === 'monitor') {
      const [metrics, jobs] = await Promise.all([api('/api/system/metrics'), api('/api/jobs')]);
      S.data.metrics = metrics; S.data.jobs = jobs;
    } else if (v === 'appearance') {
      const [uiConfig, themes, mascots] = await Promise.all([api('/api/ui/config'), api('/api/ui/themes'), api('/api/ui/mascots')]);
      S.data.uiConfig = { config: uiConfig.config, themes: themes.themes, mascots: mascots.mascots };
    } else if (v === 'settings') {
      const [overview, backups, notifications, audit, devices] = await Promise.all([api('/api/settings/overview'), api('/api/backups'), api('/api/notifications'), api('/api/audit?limit=100'), api('/api/device/list')]);
      S.data.overview = overview; S.data.backups = backups; S.data.notifications = notifications; S.data.audit = audit; S.data.devices = devices;
    }
    if (!silent && S.view === v) render();
  } catch (err) {
    if (err.status === 401) {
      S.gate = 'login';
      render();
    } else if (!silent) toast(err.message, 'err');
  }
}

async function go(view) {
  S.view = view;
  S.loaded[view] = true;
  render();
  await refreshCurrent(false);
}

function afterRender() {
  if (S.timer) { clearInterval(S.timer); S.timer = null; }
  if (S.view === 'monitor') {
    S.timer = setInterval(() => { if (S.view === 'monitor' && !S.gate) refreshCurrent(true); }, 5000);
  }
}

/* ---------------- SSE ---------------- */
function connectSSE() {
  if (S.sse) S.sse.close();
  const es = new EventSource('/api/events');
  S.sse = es;
  const dot = () => $('#sse-dot');
  es.onopen = () => dot()?.classList.add('on');
  es.onerror = () => dot()?.classList.remove('on');
  es.addEventListener('notification', (e) => {
    try {
      const { data } = JSON.parse(e.data);
      const p = data;
      if (p.title) {
        S.notifUnread += 1;
        toast(`${p.title}`, p.level === 'error' || p.status === 'dead' ? 'err' : p.level === 'warn' ? 'warn' : 'ok');
        if (p.level === 'warn' || p.status === 'dead') setMoodMessage('warn');
      }
    } catch { /* ignore */ }
  });
  es.addEventListener('agent_status', (e) => {
    try {
      const { data } = JSON.parse(e.data);
      const map = { working: 'working', idle: 'idle', thinking: 'thinking', error: 'error', success: 'success' };
      const mood = map[data.status] || 'idle';
      setMood(mood);
      if (data.status === 'success') toast(data.taskId ? `任务完成：${data.taskId}` : '任务完成', 'ok');
    } catch { /* ignore */ }
  });
  es.addEventListener('task_update', (e) => {
    try {
      const { data } = JSON.parse(e.data);
      const now = Date.now();
      if (now - lastTaskRefresh > 1500) {
        lastTaskRefresh = now;
        if (S.view === 'overview' || S.view === 'tasks' || S.view === 'monitor') setTimeout(() => refreshCurrent(true), 150);
      }
      if (data.taskStatus === 'COMPLETED' || data.taskStatus === 'FAILED') {
        if (data.taskStatus === 'COMPLETED') { setMood('success'); toast('任务已完成', 'ok'); }
        else { setMood('error'); toast('任务失败，请查看 Step 错误信息', 'err'); }
      }
    } catch { /* ignore */ }
  });
  es.addEventListener('job_run', (e) => {
    try {
      const { data } = JSON.parse(e.data);
      if (S.view === 'monitor') refreshCurrent(true);
      if (data.status === 'COMPLETED') toast('定时任务执行完成', 'ok');
      else if (data.status === 'FAILED') toast('定时任务执行失败', 'err');
    } catch { /* ignore */ }
  });
}
let warnTimer = null;
function setMoodMessage(kind) {
  setMood(kind === 'warn' ? 'error' : 'idle');
  if (warnTimer) clearTimeout(warnTimer);
  warnTimer = setTimeout(() => setMood('idle'), 4000);
}

/* ---------------- 事件处理 ---------------- */
document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const act = async () => {
    switch (action) {
      case 'gate-mode': {
        if (btn.dataset.mode === 'local') { S.gate = 'setup'; render(); }
        else { S.gate = 'remote'; S.probe = null; render(); }
        break;
      }
      case 'gate-back': { S.gate = S.status?.initialized ? 'login' : 'mode'; S.probe = null; render(); break; }
      case 'gate-recover': { S.gate = 'recover'; render(); break; }
      case 'recovery-copy': {
        const text = $('#recovery-code')?.textContent ?? '';
        try { await navigator.clipboard.writeText(text); toast('已复制恢复密钥', 'ok'); } catch { toast('复制失败，请手动选择复制', 'warn'); }
        break;
      }
      case 'recovery-continue': {
        S.pendingRecovery = null;
        S.gate = null;
        connectSSE();
        await go('overview');
        break;
      }
      case 'nav': { S.notifUnread = 0; await go(btn.dataset.view); break; }
      case 'refresh': { await refreshCurrent(false); break; }
      case 'go-notifications': { S.notifUnread = 0; await go('settings'); break; }
      case 'lang': { S.lang = S.lang === 'zh' ? 'en' : 'zh'; render(); break; }
      case 'logout': {
        try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
        if (S.sse) S.sse.close();
        S.gate = 'login';
        render();
        break;
      }
      case 'prompt-save': {
        const scope = btn.dataset.scope;
        const text = $(`#prompt-${scope}`)?.value ?? '';
        const scopeId = scope === 'model' ? ($('#prompt-model-id')?.value || 'default') : scope === 'account' ? '1' : ($('#prompt-session-id')?.value || '');
        if (scope === 'session' && !scopeId) throw new Error('请填写会话 ID');
        await api('/api/prompts', { method: 'PUT', body: { scope, scopeId, content: text } });
        toast('提示词已保存', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'prompt-preview': {
        const modelId = $('#prompt-model-id')?.value || 'default';
        const sessionId = $('#prompt-session-id')?.value || undefined;
        S.promptPreview = await api('/api/prompts/preview', { method: 'POST', body: { modelId, sessionId } });
        render();
        break;
      }
      case 'persona-export': {
        const p = (S.data.personas?.personas || []).find((x) => x.id === btn.dataset.id);
        if (p) {
          const blob = new Blob([JSON.stringify(p, null, 2)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `persona-${p.id}.json`;
          a.click();
          URL.revokeObjectURL(a.href);
        }
        break;
      }
      case 'checkin-claim': {
        const res = await api(`/api/checkins/${btn.dataset.id}/claim`, { method: 'POST' });
        toast(res.message || '领取成功', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'checkin-all': {
        const res = await api('/api/checkins/claim-all', { method: 'POST' });
        toast(res.results.length ? `已处理 ${res.results.length} 项` : '没有可自动领取的项', 'info');
        await refreshCurrent(false);
        break;
      }
      case 'job-run': {
        btn.disabled = true;
        try {
          const res = await api(`/api/jobs/${btn.dataset.id}/run`, { method: 'POST' });
          toast(`定时任务执行${res.status === 'COMPLETED' ? '成功' : '结束：' + res.status}`, res.status === 'COMPLETED' ? 'ok' : 'warn');
        } finally { btn.disabled = false; }
        await refreshCurrent(false);
        break;
      }
      case 'job-toggle': {
        await api(`/api/jobs/${btn.dataset.id}/toggle`, { method: 'POST', body: { enabled: btn.dataset.enabled === '1' } });
        await refreshCurrent(false);
        break;
      }
      case 'job-del': {
        await api(`/api/jobs/${btn.dataset.id}`, { method: 'DELETE' });
        toast('已删除定时任务', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'theme-pick': {
        const id = btn.dataset.id;
        S.appearanceTheme = id;
        document.documentElement.dataset.theme = id;
        $$('.theme-card').forEach((el) => el.classList.toggle('active', el.dataset.id === id));
        if (S.pub) S.pub.theme = id;
        if (S.data.uiConfig) S.data.uiConfig.config.theme = id;
        await api('/api/ui/config', { method: 'PUT', body: { theme: id } });
        toast('主题已切换（未刷新页面）', 'ok');
        break;
      }
      case 'bg-upload': {
        const file = $('#bg-file')?.files?.[0];
        if (!file) throw new Error('请先选择图片文件');
        if (file.size > 5 * 1024 * 1024) throw new Error('背景图超过 5MB 上限');
        const buf = await file.arrayBuffer();
        const res = await api('/api/ui/background', { method: 'POST', rawBody: buf, contentType: file.type || 'application/octet-stream' });
        await loadPublic();
        await refreshCurrent(false);
        toast(`背景已上传（${(res.size / 1024).toFixed(0)} KiB）`, 'ok');
        break;
      }
      case 'bg-reset': {
        await api('/api/ui/config', { method: 'PUT', body: { backgroundUrl: null } });
        await loadPublic();
        await refreshCurrent(false);
        toast('已移除背景图', 'ok');
        break;
      }
      case 'mascot-mood': { setMood(btn.dataset.state); break; }
      case 'mascot-upload': {
        const file = $('#mascot-file')?.files?.[0];
        if (!file) throw new Error('请先选择吉祥物 JSON 包');
        const text = await file.text();
        let pack;
        try { pack = JSON.parse(text); } catch { throw new Error('文件不是合法 JSON'); }
        await api('/api/ui/mascots', { method: 'POST', body: { pack } });
        toast('吉祥物包已通过校验并加载', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'device-revoke': {
        await api(`/api/device/${btn.dataset.id}/revoke`, { method: 'POST' });
        toast('已吊销', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'revoke-sessions': {
        const res = await api('/api/auth/revoke-sessions', { method: 'POST' });
        toast(`已注销 ${res.revoked} 个其他会话`, 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'backup-create': {
        btn.disabled = true;
        try {
          const res = await api('/api/backups', { method: 'POST' });
          toast(`备份完成（${fmtBytes(res.backup.size)}，校验${res.backup.ok ? '通过' : '失败'}）`, res.backup.ok ? 'ok' : 'err');
        } finally { btn.disabled = false; }
        await refreshCurrent(false);
        break;
      }
      case 'backup-pick': {
        const input = $('#restore-file');
        if (input) { input.value = btn.dataset.file; input.focus(); }
        break;
      }
      case 'dead-replay': {
        const res = await api(`/api/notifications/dead-letters/${btn.dataset.id}/replay`, { method: 'POST' });
        toast(`重投结果：${res.result.status}`, res.result.status === 'delivered' ? 'ok' : 'warn');
        await refreshCurrent(false);
        break;
      }
      case 'model-pick-test': {
        const sel = $('#model-picker');
        const opt = sel?.options[sel.selectedIndex];
        toast(opt && opt.value ? `当前选择：${opt.textContent}` : '请先在下方添加供应商并选择模型', opt && opt.value ? 'ok' : 'warn');
        break;
      }
      default: break;
    }
  };
  try {
    await act();
  } catch (err) {
    toast(err.message || '操作失败', 'err', 5000);
    if (err.status === 401) { S.gate = 'login'; render(); }
  }
});

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('form[data-form]');
  if (!form) return;
  ev.preventDefault();
  const kind = form.dataset.form;
  const fd = new FormData(form);
  const data = Object.fromEntries(fd.entries());
  const submitBtn = form.querySelector('button:not([type="button"])');
  if (submitBtn) submitBtn.disabled = true;
  try {
    switch (kind) {
      case 'probe': {
        S.probeUrl = data.url;
        S.probe = await api('/api/mode/probe', { method: 'POST', body: { url: data.url }, auth: false });
        render();
        break;
      }
      case 'setup': {
        if (data.password !== data.confirm) throw new Error('两次输入的密码不一致');
        const res = await api('/api/auth/setup', { method: 'POST', body: { password: data.password }, auth: false });
        S.status.initialized = true;
        S.pendingRecovery = res.recoveryCode;
        render();
        break;
      }
      case 'login': {
        await api('/api/auth/login', { method: 'POST', body: { password: data.password }, auth: false });
        S.gate = null;
        S.notifUnread = 0;
        await loadPublic();
        connectSSE();
        await go('overview');
        toast('登录成功', 'ok');
        break;
      }
      case 'recover': {
        const res = await api('/api/auth/recover', { method: 'POST', body: { recoveryCode: data.recoveryCode, newPassword: data.newPassword }, auth: false });
        S.gate = 'login';
        toast(`主密码已重置（耗时 ${Math.round(res.durationMs)}ms，重新加密 ${res.reencrypted} 条凭证）。请用新密码登录，并保存新恢复密钥：${res.newRecoveryCode}`, 'ok', 12000);
        render();
        break;
      }
      case 'boot': {
        const res = await api('/api/tasks/boot', { method: 'POST', body: { instruction: data.instruction, role: data.role || undefined, thinkingDepth: data.thinkingDepth } });
        toast(`任务已创建：${res.task.task.status}`, res.task.task.status === 'COMPLETED' ? 'ok' : 'warn');
        form.reset();
        await refreshCurrent(false);
        if (S.view !== 'tasks') await go('tasks'); else render();
        break;
      }
      case 'persona': {
        await api('/api/personas', { method: 'POST', body: { id: data.id, name: data.name, identity: data.identity, behavior: data.behavior, capability: data.capability, memory: data.memory, collaboration: data.collaboration } });
        toast('人设已保存', 'ok');
        form.reset();
        await refreshCurrent(false);
        break;
      }
      case 'provider': {
        await api('/api/providers', { method: 'POST', body: { name: data.name, label: data.label, protocol: data.protocol, baseUrl: data.baseUrl, models: data.models, apiKey: data.apiKey || undefined } });
        form.reset();
        await refreshCurrent(false);
        toast('供应商已添加，凭证已加密存储', 'ok');
        break;
      }
      case 'route': {
        const cur = (S.data.providers?.routes || []).filter((r) => !(r.match_kind === data.matchKind && r.match_value === (data.matchValue || '*'))).map((r) => ({ matchKind: r.match_kind, matchValue: r.match_value, providerId: r.provider_id, model: r.model, priority: r.priority }));
        cur.push({ matchKind: data.matchKind, matchValue: data.matchKind === 'default' ? '*' : data.matchValue, providerId: data.providerId, model: data.model, priority: 100 });
        await api('/api/providers/routes', { method: 'PUT', body: { routes: cur } });
        toast('路由已保存', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'translate': {
        S.translateResult = await api('/api/translate', { method: 'POST', body: { text: data.text, targetLang: data.targetLang, mode: data.mode } });
        render();
        break;
      }
      case 'permission': {
        const caps = {};
        if (data.thinking) caps.thinking_depth = data.thinking.split(',').filter(Boolean);
        else caps.thinking_depth = [];
        if (data.external) caps.external_services = data.external.split(',').map((s) => s.trim()).filter(Boolean);
        if (data.budget !== '' && data.budget != null) caps.budget_usd = Number(data.budget);
        await api('/api/permissions', { method: 'PUT', body: { agent: data.agent, providerId: data.providerId || null, caps } });
        toast('权限规则已保存', 'ok');
        await refreshCurrent(false);
        break;
      }
      case 'job': {
        await api('/api/jobs', { method: 'POST', body: { name: data.name, kind: data.kind, schedule: data.schedule, timezone: data.timezone } });
        toast('定时任务已添加', 'ok');
        form.reset();
        await refreshCurrent(false);
        break;
      }
      case 'appearance': {
        await api('/api/ui/config', { method: 'PUT', body: { loginTitle: data.loginTitle, loginSubtitle: data.loginSubtitle, sidebarName: data.sidebarName, footerText: data.footerText, emptyStateText: data.emptyStateText, density: data.density, radius: Number(data.radius), fontFamily: data.fontFamily } });
        await loadPublic();
        await refreshCurrent(false);
        toast('外观设置已保存', 'ok');
        break;
      }
      case 'mascot': {
        await api('/api/ui/config', { method: 'PUT', body: { mascot: { id: data.id, size: Number(data.size), enabled: data.enabled === '1' } } });
        await loadPublic();
        await refreshCurrent(false);
        toast('吉祥物设置已应用', 'ok');
        break;
      }
      case 'change-pw': {
        const res = await api('/api/auth/change-password', { method: 'POST', body: { oldPassword: data.oldPassword, newPassword: data.newPassword } });
        toast(`主密码已更新：耗时 ${Math.round(res.durationMs)}ms，重新加密 ${res.reencrypted} 条凭证。新恢复密钥：${res.newRecoveryCode}`, 'ok', 15000);
        form.reset();
        await refreshCurrent(false);
        break;
      }
      case 'device-approve': {
        await api('/api/device/approve', { method: 'POST', body: { userCode: data.userCode } });
        toast('设备授权已批准，请回到终端获取令牌', 'ok');
        form.reset();
        await refreshCurrent(false);
        break;
      }
      case 'restore': {
        try {
          await api('/api/backups/restore', { method: 'POST', body: { file: data.file, password: data.password } });
          toast('恢复成功，已重新加载数据', 'ok', 6000);
        } catch (err) {
          const msg = err.data?.error?.message || err.message;
          const g = err.data?.error?.guidance ? `\n${err.data.error.guidance}` : '';
          toast(`恢复被拒绝：${msg}${g}`, 'err', 10000);
          throw err;
        }
        await refreshCurrent(false);
        break;
      }
      case 'notif-test': {
        const res = await api('/api/notifications/test', { method: 'POST', body: { channel: data.channel, title: data.title } });
        toast(`投递结果：${res.result.status}${res.result.error ? '（' + res.result.error + '）' : ''}`, res.result.status === 'delivered' ? 'ok' : 'warn');
        await refreshCurrent(false);
        break;
      }
      case 'settings-general': {
        await api('/api/settings/overview', { method: 'PUT', body: { timezone: data.timezone, webhookUrl: data.webhookUrl } });
        toast('系统设置已保存', 'ok');
        await refreshCurrent(false);
        break;
      }
      default: break;
    }
  } catch (err) {
    if (!(kind === 'restore')) toast(err.message || '操作失败', 'err', 5000);
    if (err.status === 401 && kind !== 'login' && kind !== 'setup') { S.gate = 'login'; render(); }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

boot();
