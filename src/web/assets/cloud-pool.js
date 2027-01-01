/* NexusControl v0.3 扩展视图与交互：云主机（Octopus 原生接入）、额度池、模型预设/外部网关接入、自定义吉祥物、侧栏收起 */
/* global S, $, $$, esc, api, toast, render, refreshCurrent, loadPublic, applyPublic, pill, go */

function fmtQuotaNum(n) {
  if (n === undefined || n === null || !Number.isFinite(Number(n))) return '—';
  return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

function copyTextFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
}

async function doCopyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else copyTextFallback(text);
    toast('已复制到剪贴板', 'ok');
  } catch {
    copyTextFallback(text);
    toast('已复制到剪贴板', 'ok');
  }
}

/* ---------------- 云主机（Octopus 原生登录 + 云主机接管） ---------------- */
function viewCloud() {
  const st = S.data.octo || { connected: false, serverUrl: 'https://octoterm.si' };
  const tab = S.octoTab || 'device';
  const tabs = [
    ['device', '设备码登录（推荐）'],
    ['oauth', 'GitHub / Google 登录'],
    ['email', '邮箱验证码'],
    ['token', '导入 Token'],
  ];

  let loginHtml = '';
  if (!st.connected) {
    const tabsHtml = tabs.map(([id, label]) => `<button type="button" class="${tab === id ? '' : 'ghost'} small" data-action="octo-tab" data-tab="${id}">${label}</button>`).join('');
    let panel = '';
    if (tab === 'device') {
      panel = `<p class="muted small">点击下方按钮生成一次性用户码与官方授权链接。浏览器打开授权页并确认账号后，本页会自动完成登录并接管你的 Octopus 云主机。</p>
        <div class="row"><button data-action="octo-device-start">生成授权码并开始登录</button><button class="ghost small" data-action="octo-meta-check">检测服务可达性</button></div>`;
    } else if (tab === 'oauth') {
      panel = `<p class="muted small">通过 Octopus 官方 OAuth 页面授权登录（支持 GitHub 与 Google 账号）。</p>
        <div class="row"><button data-action="octo-oauth-start" data-provider="github">使用 GitHub 登录</button><button class="ghost" data-action="octo-oauth-start" data-provider="google">使用 Google 登录</button></div>`;
    } else if (tab === 'email') {
      panel = `<form data-form="octo-email-send" class="row">
          <label class="field grow">邮箱地址<input name="email" type="email" placeholder="you@example.com" required/></label>
          <button style="align-self:flex-end" class="ghost">发送验证码</button>
        </form>
        <form data-form="octo-email-verify" class="row" style="margin-top:8px">
          <input type="hidden" name="email" value="${esc(S.octoEmail || '')}" id="octo-email-hidden"/>
          <label class="field grow">6 位邮箱验证码<input name="code" placeholder="输入邮箱收到的验证码" required/></label>
          <button style="align-self:flex-end">邮箱登录</button>
        </form>
        ${S.octoEmail ? `<p class="muted small" style="margin-top:6px">验证码已发送至 ${esc(S.octoEmail)}（如未发送请先点击上方“发送验证码”）。</p>` : ''}`;
    } else {
      panel = `<form data-form="octo-token" class="col">
        <label class="field">Access Token<input name="accessToken" type="password" placeholder="粘贴 Octopus accessToken" required/></label>
        <label class="field" style="margin-top:8px">Refresh Token（可选，填入后自动续期）<input name="refreshToken" type="password" placeholder="粘贴 Octopus refreshToken"/></label>
        <div class="row" style="margin-top:8px"><button>验证并接管账号</button></div>
      </form>`;
    }
    loginHtml = `<div class="card">
      <h2>原生登录 Octopus（章鱼终端）</h2>
      <p class="muted small" style="margin-top:-6px">官方账号协议直连（P-256 设备签名、轮换 Refresh Token、加密落盘）。登录后可在下方直接管理免费 2C4G 云主机、生成预览网址与查看积分额度池。</p>
      <form class="row" onsubmit="return false" style="margin-bottom:10px">
        <label class="field grow">Octopus 服务地址<input id="octo-server-url" value="${esc(st.serverUrl || 'https://octoterm.si')}" placeholder="https://octoterm.si"/></label>
      </form>
      <div class="row" style="flex-wrap:wrap;gap:8px;margin-bottom:14px">${tabsHtml}</div>
      ${panel}
      ${S.octoPending ? `<div class="card" style="margin-top:14px;background:var(--surface-2)">
        <h3 style="margin:0 0 8px">等待授权确认…</h3>
        ${S.octoPending.userCode ? `<div class="row between"><span class="muted small">用户码</span><b class="mono" style="font-size:22px;letter-spacing:2px">${esc(S.octoPending.userCode)}</b></div>` : ''}
        <div class="url-box"><a href="${esc(S.octoPending.url)}" target="_blank" rel="noopener">${esc(S.octoPending.url)}</a></div>
        <div class="row" style="margin-top:10px"><a class="btn small" href="${esc(S.octoPending.url)}" target="_blank" rel="noopener">打开授权页面</a><button class="ghost small" data-action="copy-text" data-copy="${esc(S.octoPending.url)}">复制链接</button><span class="pill accent">自动轮询中</span></div>
      </div>` : ''}
      ${S.octoMeta ? `<pre class="code-block">${esc(JSON.stringify(S.octoMeta, null, 2))}</pre>` : ''}
    </div>`;
  } else {
    loginHtml = `<div class="card">
      <div class="row between" style="flex-wrap:wrap;gap:10px">
        <div><h2 style="margin:0">Octopus 账号已接管</h2><div class="muted small" style="margin-top:4px">服务：${esc(st.serverUrl)} · 账号：${esc(st.account?.name || st.account?.email || st.account?.id || '已授权设备')}</div></div>
        <div class="row"><span class="pill ok">在线连接</span><button class="ghost small" data-action="refresh">刷新</button><button class="ghost small" data-action="octo-logout">退出 Octopus</button></div>
      </div>
      <div class="row" style="margin-top:14px;flex-wrap:wrap">
        <button class="small" data-action="octo-connect-ai" data-proto="openai">将 Octopus AI 接入模型供应商</button>
        <button class="ghost small" data-action="octo-connect-ai" data-proto="anthropic">接入 Claude Messages 通道</button>
        <span class="muted small">接入后可在模型页与外部工具（Claude Code / Codex 等）共用 Octopus 额度</span>
      </div>
    </div>`;
  }

  if (!st.connected) return loginHtml;

  const cl = S.data.octoCloud || { machines: [], plans: [], devices: [] };
  const machines = cl.machines || [];
  const plans = cl.plans || [];
  const bill = S.data.octoBilling;
  const s = bill?.summary;
  const w = s?.wallet;
  const rem = Number(s?.remainingCredits ?? 0);
  const tot = Number(s?.totalCredits ?? 0);
  const pct = tot > 0 ? Math.min(100, Math.round((rem / tot) * 1000) / 10) : 0;

  return `${loginHtml}
    ${s ? `<div class="card">
      <div class="row between"><h2 style="margin:0">Octopus 积分与钱包额度</h2><button class="ghost small" data-action="refresh">同步额度</button></div>
      <div class="grid three" style="margin-top:12px">
        <div class="card" style="margin:0"><div class="muted small">可用积分 Credits</div><div style="font-size:24px;font-weight:700;margin-top:4px">${fmtQuotaNum(rem)}</div><div class="bar"><span style="width:${pct}%;background:var(--accent)"></span></div><div class="muted small" style="margin-top:4px">总额 ${fmtQuotaNum(tot)} · 套餐 ${esc(s.effectivePlanName || s.effectivePlanId || '—')}</div></div>
        <div class="card" style="margin:0"><div class="muted small">钱包余额（可用）</div><div style="font-size:24px;font-weight:700;margin-top:4px">${fmtQuotaNum(w?.availableBalance ?? s.availableBalance)}</div><div class="muted small" style="margin-top:8px">赠送 ${fmtQuotaNum(w?.giftBalance)} · 现金 ${fmtQuotaNum(w?.cashBalance)}</div></div>
        <div class="card" style="margin:0"><div class="muted small">累计消耗 / 冻结</div><div style="font-size:24px;font-weight:700;margin-top:4px">${fmtQuotaNum(w?.totalConsumed)}</div><div class="muted small" style="margin-top:8px">冻结金额 ${fmtQuotaNum(w?.frozenAmount)}</div></div>
      </div>
      ${(bill.batches || []).length ? `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>额度包</th><th>来源</th><th>可用 / 总额</th><th>状态</th></tr></thead><tbody>
        ${bill.batches.slice(0, 8).map((b) => `<tr><td>${esc(b.label || b.sourceType)}</td><td class="small muted">${esc(b.sourceType)}</td><td>${fmtQuotaNum(b.availableCredits)} / ${fmtQuotaNum(b.totalCredits)}</td><td>${pill(b.status)}</td></tr>`).join('')}
      </tbody></table></div>` : ''}
    </div>` : ''}

    <div class="card">
      <div class="row between" style="flex-wrap:wrap;gap:8px"><h2 style="margin:0">云主机（Octopus Cloud）</h2><button class="ghost small" data-action="refresh">刷新云主机</button></div>
      <p class="muted small" style="margin-top:6px">账号下每台云主机可单独开机、休眠、重置；填入服务端口（如 3000 / 8080）生成带鉴权的 HTTPS 预览网址即可直接访问云主机上的应用。</p>
      <div class="row" style="flex-wrap:wrap;gap:8px;align-items:flex-end;margin:10px 0">
        <label class="field">预览服务端口<input id="octo-preview-port" type="number" value="3000" min="1" max="65535" style="width:120px"/></label>
        <span class="muted small">点击机器卡片上的“生成预览链接”获取公网可访问地址</span>
      </div>
      ${machines.length ? machines.map((m) => {
        const cpu = m.plan?.cpuMilli ? `${(m.plan.cpuMilli / 1000).toFixed(m.plan.cpuMilli % 1000 ? 1 : 0)} 核` : '2 核';
        const mem = m.plan?.memoryMb ? `${(m.plan.memoryMb / 1024).toFixed(m.plan.memoryMb % 1024 ? 1 : 0)} GB` : '4 GB';
        const tUsage = m.usage?.totalTrafficBytes != null ? `${(m.usage.totalTrafficBytes / 1073741824).toFixed(2)} GB` : '—';
        const tLimit = m.usage?.trafficLimitBytes ? `${(m.usage.trafficLimitBytes / 1073741824).toFixed(0)} GB` : '—';
        const stCls = m.state === 'running' || m.online ? 'ok' : m.state === 'starting' || m.state === 'provisioning' ? 'accent' : 'warn';
        return `<div class="list-item" style="margin-top:10px;padding:14px;border:1px solid var(--border);border-radius:12px">
          <div class="row between" style="flex-wrap:wrap;gap:8px">
            <div><b>${esc(m.name || m.id)}</b> <span class="muted small mono">${esc(m.id)}</span><div style="margin-top:6px">${pill(m.state || (m.online ? 'online' : 'stopped'), stCls)} ${m.online ? pill('在线', 'ok') : ''} ${m.agentBusy ? pill('Agent 忙碌', 'accent') : ''}</div></div>
            <div class="muted small">${cpu} · ${mem} · 磁盘 ${m.plan?.diskGb ?? 20} GB · 流量 ${tUsage} / ${tLimit}</div>
          </div>
          <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:8px">
            <button class="small" data-action="octo-cloud-action" data-id="${esc(m.id)}" data-act="start">开机/唤醒</button>
            <button class="ghost small" data-action="octo-cloud-action" data-id="${esc(m.id)}" data-act="stop">休眠</button>
            <button class="small" data-action="octo-preview" data-id="${esc(m.id)}">生成预览链接</button>
            <a class="ghost small btn-link" href="https://${esc(m.previewSlug)}.preview.octoterm.si" target="_blank" rel="noopener">直达默认预览</a>
            <button class="ghost small" data-action="octo-cloud-action" data-id="${esc(m.id)}" data-act="reset">重置系统</button>
          </div>
        </div>`;
      }).join('') : `<div class="msg" style="margin-top:10px">当前账号暂无云主机实例${cl.error ? `（${esc(cl.error)}）` : '，可在下方开通免费云主机（若套餐开放）'}。</div>`}

      <form data-form="octo-cloud-create" class="row" style="margin-top:14px;flex-wrap:wrap">
        <label class="field grow">新云主机名称<input name="name" placeholder="Octopus Cloud（可留空自动命名）"/></label>
        <label class="field grow">套餐<select name="planId">${plans.length ? plans.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.id)}（${Math.round((p.cpuMilli || 2000) / 1000)}核/${Math.round((p.memoryMb || 4096) / 1024)}G）${p.available ? '' : ' · 不可用'}</option>`).join('') : '<option value="">默认免费 2C4G 套餐</option>'}</select></label>
        <button style="align-self:flex-end">开通云主机</button>
      </form>
      ${S.octoPreview ? `<div class="url-box"><span>预览链接：</span><a href="${esc(S.octoPreview.url)}" target="_blank" rel="noopener">${esc(S.octoPreview.url)}</a><button class="ghost small" data-action="copy-text" data-copy="${esc(S.octoPreview.url)}">复制</button></div>` : ''}
    </div>`;
}

/* ---------------- 额度池（全部模型服务商 + Octopus 钱包） ---------------- */
function viewPool() {
  const pool = S.data.pool || { providers: [], summary: {} };
  const sum = pool.summary || {};
  const rb = sum.remainingByUnit || {};
  const items = pool.providers || [];
  return `
    <div class="card">
      <div class="row between" style="flex-wrap:wrap;gap:8px">
        <div><h2 style="margin:0">模型额度池总览</h2><p class="muted small" style="margin:4px 0 0">汇总各服务商可用余额/积分、手动配额与本地累计 Token 消耗；已登录客户端也能查看同一份池子。</p></div>
        <button data-action="pool-refresh">重新查询上游余额</button>
      </div>
      <div class="grid three" style="margin-top:14px">
        <div class="card" style="margin:0"><div class="muted small">本地累计 Token</div><div style="font-size:24px;font-weight:700;margin-top:4px">${fmtQuotaNum(sum.localTokens || 0)}</div><div class="muted small" style="margin-top:6px">累计估算费用 $${fmtQuotaNum(sum.localCostUsd || 0)}</div></div>
        <div class="card" style="margin:0"><div class="muted small">上游剩余额度（按币种）</div><div style="font-size:20px;font-weight:700;margin-top:6px">${Object.keys(rb).length ? Object.entries(rb).map(([k, v]) => `<div>${esc(k)}：${fmtQuotaNum(v)}</div>`).join('') : '—'}</div></div>
        <div class="card" style="margin:0"><div class="muted small">接入服务商数量</div><div style="font-size:24px;font-weight:700;margin-top:4px">${sum.providerCount ?? items.length}</div><div class="muted small" style="margin-top:6px">支持自动探测余额 + 手动配额</div></div>
      </div>
    </div>

    <div class="card">
      <h2>各服务商额度明细</h2>
      <div class="table-wrap"><table><thead><tr><th>供应商</th><th>额度来源</th><th>可用 / 总额</th><th>使用进度</th><th>本地 Token / 费用</th><th>手动配额设置</th></tr></thead><tbody>
        ${items.length ? items.map((it) => {
          const pct = it.percent !== undefined ? it.percent : 0;
          const col = it.percent !== undefined && it.percent < 15 ? 'var(--err)' : it.percent !== undefined && it.percent < 35 ? 'var(--warn)' : 'var(--accent)';
          return `<tr>
            <td><b>${esc(it.label || it.name)}</b><div class="muted small">${esc(it.protocol)}</div></td>
            <td class="small">${esc(it.source)}${it.error ? `<div class="muted small">探测失败：${esc(it.error)}</div>` : ''}</td>
            <td class="mono">${it.remaining !== undefined ? `${fmtQuotaNum(it.remaining)} ${esc(it.unit)}` : '—'}${it.total ? `<div class="muted small">共 ${fmtQuotaNum(it.total)}</div>` : ''}</td>
            <td style="min-width:130px">${it.percent !== undefined ? `<div class="bar"><span style="width:${pct}%;background:${col}"></span></div><div class="muted small" style="margin-top:3px">剩余 ${pct}%</div>` : '<span class="muted small">按用量累计</span>'}</td>
            <td class="small mono">${fmtQuotaNum(it.localUsage?.totalTokens || 0)} tok<br/>$${fmtQuotaNum(it.localUsage?.costUsd || 0)}</td>
            <td><div class="row" style="gap:4px;flex-wrap:nowrap"><input id="quota-total-${esc(it.providerId)}" type="number" step="any" min="0" placeholder="总额(可选)" value="${it.manual?.total ?? ''}" style="width:105px;padding:5px 7px;font-size:12px"/><input id="quota-unit-${esc(it.providerId)}" value="${esc(it.manual?.unit || 'CNY')}" style="width:64px;padding:5px 7px;font-size:12px"/><button class="small" data-action="pool-manual-save" data-id="${esc(it.providerId)}">保存</button></div></td>
          </tr>`;
        }).join('') : '<tr><td colspan="6" class="muted">尚未添加模型供应商，请前往「模型与协议」按预设一键添加</td></tr>'}
      </tbody></table></div>
      <p class="muted small" style="margin-top:10px">提示：DeepSeek、Moonshot、OpenRouter、硅基流动、Octopus AI 会自动查询远程余额；无余额 API 的服务商（如企业中转）可填写“手动总额”，系统用总额减去本地累计 Token 计算剩余配额。</p>
    </div>`;
}

/* ---------------- 模型供应商：预设 + 外部工具接入卡片（插入 viewModels 顶部/底部） ---------------- */
function providerPresetCardHtml() {
  const presets = S.data.presets || [];
  return `<div class="card">
    <h2>快速添加服务商（预设模板 · 可多次添加同一类型）</h2>
    <p class="muted small" style="margin-top:-6px">内置 OpenAI、Anthropic、DeepSeek、Kimi、通义、智谱、MiniMax、硅基流动、OpenRouter、Gemini、Groq、Mistral、xAI、Ollama 等模板，可填多把 Key 建多条供应商。</p>
    <form data-form="provider-preset" class="row" style="flex-wrap:wrap">
      <label class="field grow">服务商模板<select name="preset">${presets.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('')}</select></label>
      <label class="field grow">API Key<input name="apiKey" type="password" placeholder="sk-…（Ollama 可留空）"/></label>
      <label class="field">自定义名称（可选）<input name="name" placeholder="留空自动生成"/></label>
      <button style="align-self:flex-end">按模板添加</button>
    </form>
  </div>`;
}

function gatewayExternalCardHtml() {
  const gk = S.data.gatewayKeys || { keys: [], endpoints: null };
  const ep = gk.endpoints || { openaiBase: `${location.origin}/v1`, anthropicBase: location.origin };
  const tok = S.lastGatewayToken || '';
  const keyVal = tok || '在此粘贴生成的 nxg_ 密钥';
  const ccSnippet = `export ANTHROPIC_BASE_URL=${ep.anthropicBase}\nexport ANTHROPIC_AUTH_TOKEN=${keyVal}\nexport ANTHROPIC_MODEL=${'deepseek-chat'}\n# 然后直接运行：claude`;
  const codexSnippet = `export OPENAI_BASE_URL=${ep.openaiBase}\nexport OPENAI_API_KEY=${keyVal}\n# OpenAI SDK / Codex（wire_api="chat"）/ Cline / Continue 均使用上面两行`;
  return `<div class="card">
    <div class="row between" style="flex-wrap:wrap;gap:8px"><h2 style="margin:0">外部统一网关（任何机器 · 任何工具可用）</h2><button class="ghost small" data-action="refresh">刷新密钥列表</button></div>
    <p class="muted small" style="margin-top:6px">服务端配置好供应商后，本页暴露标准 OpenAI（<code>/v1/chat/completions</code>、<code>/v1/models</code>）与 Anthropic（<code>/v1/messages</code>）接口，监听 ${esc(ep.bind || '0.0.0.0')}，其他电脑或手机填下面地址与网关密钥即可直接调用，无需导出上游真实 Key。</p>
    <div class="grid two" style="margin-top:10px">
      <div class="url-box" style="margin-top:0"><span class="small">OpenAI Base URL</span><b class="mono small">${esc(ep.openaiBase)}</b><button class="ghost small" data-action="copy-text" data-copy="${esc(ep.openaiBase)}">复制</button></div>
      <div class="url-box" style="margin-top:0"><span class="small">Anthropic Base</span><b class="mono small">${esc(ep.anthropicBase)}</b><button class="ghost small" data-action="copy-text" data-copy="${esc(ep.anthropicBase)}">复制</button></div>
    </div>
    <form data-form="gateway-key" class="row" style="margin-top:12px">
      <label class="field grow">密钥备注<input name="label" placeholder="例如：笔记本 Claude Code / 手机端"/></label>
      <button style="align-self:flex-end">生成网关密钥</button>
    </form>
    ${tok ? `<div class="msg ok" style="margin-top:10px">新密钥（只显示一次，请立即复制保存）：<div class="code-block">${esc(tok)}</div><button class="small" style="margin-top:6px" data-action="copy-text" data-copy="${esc(tok)}">复制完整密钥</button></div>` : ''}
    ${(gk.keys || []).length ? `<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>备注</th><th>前缀</th><th>创建时间</th><th>状态</th><th></th></tr></thead><tbody>
      ${gk.keys.map((k) => `<tr><td>${esc(k.label)}</td><td class="mono">${esc(k.prefix)}…</td><td class="small muted">${esc((k.createdAt || '').slice(0, 19).replace('T', ' '))}</td><td>${k.revokedAt ? pill('已吊销', 'err') : pill('有效', 'ok')}</td><td>${k.revokedAt ? '' : `<button class="ghost small" data-action="gateway-key-revoke" data-id="${esc(k.id)}">吊销</button>`}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted small" style="margin-top:10px">尚未生成网关密钥。生成后即可填到任何机器的 Claude Code、Codex、OpenAI SDK、Cherry Studio、NextChat 等工具里。</p>'}
    <div class="grid two" style="margin-top:12px">
      <div><div class="row between"><b class="small">Claude Code（Anthropic 原生协议）</b><button class="ghost small" data-action="copy-text" data-copy="${esc(ccSnippet)}">复制</button></div><pre class="code-block">${esc(ccSnippet)}</pre></div>
      <div><div class="row between"><b class="small">Codex / OpenAI 兼容工具</b><button class="ghost small" data-action="copy-text" data-copy="${esc(codexSnippet)}">复制</button></div><pre class="code-block">${esc(codexSnippet)}</pre></div>
    </div>
  </div>`;
}

function customMascotSectionHtml() {
  const mascots = S.data.uiConfig?.mascots || [];
  const custom = mascots.filter((m) => !m.builtin);
  return `<div class="card" style="margin-top:12px">
    <h3 style="margin:0 0 8px">上传图片作为自定义吉祥物</h3>
    <p class="muted small" style="margin-top:0">支持 PNG / JPG / WebP / GIF（魔数校验，1MB 以内），上传后立即作为当前吉祥物显示在登录页、侧边栏与总览页。</p>
    <div class="row" style="flex-wrap:wrap;align-items:center">
      <input type="file" id="mascot-img-file" accept="image/png,image/jpeg,image/webp,image/gif" class="grow"/>
      <input id="mascot-img-name" placeholder="名称（可选）" style="max-width:170px"/>
      <button class="small" data-action="mascot-upload-image">上传并启用</button>
    </div>
    ${custom.length ? `<div class="row" style="margin-top:10px;flex-wrap:wrap;gap:8px">${custom.map((m) => `<span class="pill">${esc(m.name)}</span><button class="ghost small" data-action="mascot-delete" data-id="${esc(m.id)}" style="margin-left:-6px">删除</button>`).join('')}</div>` : ''}
  </div>`;
}

/* ---------------- Octopus 轮询 ---------------- */
function startOctoPolling(pending) {
  if (S.octoPollTimer) clearInterval(S.octoPollTimer);
  S.octoPending = pending;
  render();
  const tick = async () => {
    try {
      const res = await api('/api/octopus/login/device/poll', { method: 'POST', body: { serverUrl: pending.serverUrl, deviceCode: pending.deviceCode } });
      if (res.status === 'signed_in') {
        clearInterval(S.octoPollTimer);
        S.octoPollTimer = null;
        S.octoPending = null;
        toast('Octopus 登录成功，云主机已同步', 'ok');
        if (S.view !== 'cloud') await go('cloud');
        else await refreshCurrent(false);
      } else if (['denied', 'expired', 'device_limit'].includes(res.status)) {
        clearInterval(S.octoPollTimer);
        S.octoPollTimer = null;
        S.octoPending = null;
        toast(`Octopus 登录未完成：${res.status}`, 'err');
        render();
      }
    } catch (err) {
      clearInterval(S.octoPollTimer);
      S.octoPollTimer = null;
      S.octoPending = null;
      toast(`Octopus 登录轮询中断：${err.message}`, 'err');
      render();
    }
  };
  S.octoPollTimer = setInterval(tick, Math.max(3, pending.interval || 3) * 1000);
}

/* ---------------- 动作分发 ---------------- */
async function handleExtraAction(action, btn) {
  switch (action) {
    case 'toggle-sidebar': {
      S.sidebarCollapsed = !S.sidebarCollapsed;
      try { localStorage.setItem('nc_sidebar_collapsed', S.sidebarCollapsed ? '1' : '0'); } catch { /* ignore */ }
      $('.shell')?.classList.toggle('sidebar-collapsed', S.sidebarCollapsed);
      return true;
    }
    case 'copy-text': {
      await doCopyText(btn.dataset.copy || '');
      return true;
    }
    case 'go-change-password': {
      await go('settings');
      setTimeout(() => $('form[data-form="change-pw"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
      return true;
    }
    case 'octo-tab': {
      S.octoTab = btn.dataset.tab;
      render();
      return true;
    }
    case 'octo-meta-check': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      S.octoMeta = await api(`/api/octopus/server-meta?serverUrl=${encodeURIComponent(serverUrl || 'https://octoterm.si')}`);
      toast('Octopus 服务可达', 'ok');
      render();
      return true;
    }
    case 'octo-device-start': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      const res = await api('/api/octopus/login/device/start', { method: 'POST', body: { serverUrl } });
      startOctoPolling({ serverUrl: res.serverUrl, deviceCode: res.deviceCode, userCode: res.userCode, url: res.verificationUriComplete || res.verificationUri, interval: res.interval });
      toast('授权码已生成，请在打开的页面确认登录', 'ok');
      return true;
    }
    case 'octo-oauth-start': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      const provider = btn.dataset.provider || 'github';
      const res = await api('/api/octopus/login/oauth/start', { method: 'POST', body: { provider, serverUrl } });
      startOctoPolling({ serverUrl: res.serverUrl, deviceCode: res.deviceCode, userCode: '', url: res.authorizeUrl, interval: res.interval });
      return true;
    }
    case 'octo-logout': {
      if (S.octoPollTimer) clearInterval(S.octoPollTimer);
      S.octoPending = null;
      await api('/api/octopus/logout', { method: 'POST', body: {} });
      toast('已退出 Octopus 账号', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'octo-connect-ai': {
      const proto = btn.dataset.proto === 'anthropic' ? 'anthropic' : 'openai';
      const res = await api('/api/octopus/connect-ai', { method: 'POST', body: { protocol: proto } });
      toast(`已接入 Octopus AI 模型通道（拉取到 ${res.modelCount} 个模型），前往模型页或额度池查看`, 'ok', 6000);
      await refreshCurrent(false);
      return true;
    }
    case 'octo-cloud-action': {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      await api(`/api/octopus/cloud/${encodeURIComponent(id)}/action`, { method: 'POST', body: { action: act } });
      toast(`云主机操作已下发：${act}`, 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'octo-preview': {
      const port = Number($('#octo-preview-port')?.value || 3000);
      const res = await api(`/api/octopus/cloud/${encodeURIComponent(btn.dataset.id)}/preview`, { method: 'POST', body: { port } });
      S.octoPreview = res;
      toast('预览链接已生成，可直接打开使用云主机', 'ok');
      render();
      return true;
    }
    case 'pool-refresh': {
      toast('正在查询各上游余额，请稍候…', 'info', 2000);
      S.data.pool = await api('/api/quota-pool?refresh=1');
      render();
      return true;
    }
    case 'pool-manual-save': {
      const id = btn.dataset.id;
      const rawTotal = $(`#quota-total-${CSS.escape(id)}`)?.value ?? '';
      const unit = $(`#quota-unit-${CSS.escape(id)}`)?.value || 'CNY';
      await api('/api/quota-pool/manual', { method: 'PUT', body: { providerId: id, total: rawTotal === '' ? undefined : Number(rawTotal), unit } });
      toast('手动额度已保存', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'provider-fetch-models': {
      const res = await api(`/api/providers/${encodeURIComponent(btn.dataset.id)}/fetch-models`, { method: 'POST', body: {} });
      toast(`已从上游拉取并更新 ${res.models.length} 个模型`, 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'provider-toggle': {
      const enabled = btn.dataset.enabled !== '1';
      await api(`/api/providers/${encodeURIComponent(btn.dataset.id)}`, { method: 'PUT', body: { enabled } });
      await refreshCurrent(false);
      return true;
    }
    case 'gateway-key-create': {
      await go('models');
      return true;
    }
    case 'gateway-key-revoke': {
      await api(`/api/gateway-keys/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      toast('网关密钥已吊销', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'mascot-upload-image': {
      const file = $('#mascot-img-file')?.files?.[0];
      if (!file) { toast('请先选择一张图片（PNG/JPG/WebP/GIF，1MB 内）', 'warn'); return true; }
      if (file.size > 1024 * 1024) throw new Error('图片请控制在 1MB 以内');
      const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error('读取文件失败'));
        r.readAsDataURL(file);
      });
      const name = $('#mascot-img-name')?.value || '';
      const res = await api('/api/ui/mascots/custom-image', { method: 'POST', body: { name, imageBase64: dataUrl } });
      toast('自定义吉祥物已上传并启用', 'ok');
      await loadPublic();
      await refreshCurrent(false);
      return true;
    }
    case 'mascot-delete': {
      await api(`/api/ui/mascots/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      await loadPublic();
      await refreshCurrent(false);
      toast('已删除自定义吉祥物', 'ok');
      return true;
    }
    default:
      return false;
  }
}

async function handleExtraForm(kind, data, form) {
  switch (kind) {
    case 'provider-preset': {
      const presets = S.data.presets || [];
      const p = presets.find((x) => x.id === data.preset);
      if (!p) throw new Error('模板不存在');
      if (p.id === 'octopus-ai') {
        await api('/api/octopus/connect-ai', { method: 'POST', body: { protocol: 'openai' } });
        toast('Octopus AI 已接入（令牌自动续期）', 'ok');
      } else {
        if (!p.baseUrl) throw new Error('自定义模板请使用下方手动表单填写 Base URL');
        const name = (data.name || p.id).trim();
        const autoName = (S.data.providers?.providers || []).some((x) => x.name === name) ? `${name}-${Math.floor(Math.random() * 900 + 100)}` : name;
        await api('/api/providers', { method: 'POST', body: { name: autoName, label: data.name ? `${p.label}·${data.name}` : p.label, protocol: p.protocol, baseUrl: p.baseUrl, models: p.models, apiKey: data.apiKey || undefined } });
        toast(`已按模板添加「${autoName}」供应商`, 'ok');
      }
      form.reset();
      await refreshCurrent(false);
      return true;
    }
    case 'gateway-key': {
      const res = await api('/api/gateway-keys', { method: 'POST', body: { label: data.label || '外部工具接入' } });
      S.lastGatewayToken = res.token;
      toast('网关密钥已生成', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'octo-email-send': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      await api('/api/octopus/login/email/start', { method: 'POST', body: { email: data.email, serverUrl } });
      S.octoEmail = data.email;
      toast('验证码已发送，请查收邮箱', 'ok');
      render();
      return true;
    }
    case 'octo-email-verify': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      await api('/api/octopus/login/email/verify', { method: 'POST', body: { email: data.email || S.octoEmail, code: data.code, serverUrl } });
      toast('Octopus 邮箱登录成功', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'octo-token': {
      const serverUrl = $('#octo-server-url')?.value || undefined;
      await api('/api/octopus/import-token', { method: 'POST', body: { accessToken: data.accessToken, refreshToken: data.refreshToken || undefined, serverUrl } });
      toast('Octopus Token 已验证并保存', 'ok');
      await refreshCurrent(false);
      return true;
    }
    case 'octo-cloud-create': {
      await api('/api/octopus/cloud', { method: 'POST', body: { name: data.name || undefined, planId: data.planId || undefined } });
      toast('云主机创建请求已提交，稍后自动部署上线', 'ok');
      await refreshCurrent(false);
      return true;
    }
    default:
      return false;
  }
}
