export interface ProbeStep {
  name: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

export interface ProbeResult {
  ok: boolean;
  url: string;
  steps: ProbeStep[];
  reasons: string[];
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** 服务器地址连通性探测：健康检查 + TLS 校验 + 认证预检，失败给出明确原因 */
export async function probeServer(rawUrl: string, opts: { timeoutMs?: number; fetchImpl?: FetchLike; token?: string } = {}): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const reasons: string[] = [];
  const timeout = opts.timeoutMs ?? 4000;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    return { ok: false, url: rawUrl, steps, reasons: ['地址格式非法，需形如 https://nexus.example.com'] };
  }
  if (!['http:', 'https:'].includes(base.protocol)) {
    return { ok: false, url: rawUrl, steps, reasons: ['仅支持 http/https 协议'] };
  }
  const target = base.toString().replace(/\/$/, '');

  // 1) 健康检查
  const t0 = Date.now();
  try {
    const res = await fetchImpl(`${target}/healthz`, { signal: AbortSignal.timeout(timeout) });
    const ms = Date.now() - t0;
    if (!res.ok) {
      steps.push({ name: 'healthz', ok: false, detail: `HTTP ${res.status}`, ms });
      reasons.push(`健康检查失败：HTTP ${res.status}`);
    } else {
      const body = (await res.json().catch(() => ({}))) as { status?: string; service?: string };
      const ok = body.status === 'ok';
      steps.push({ name: 'healthz', ok, detail: ok ? '服务正常' : `响应异常: ${JSON.stringify(body).slice(0, 80)}`, ms });
      if (!ok) reasons.push('健康检查响应格式不符（缺少 status=ok）');
    }
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    const cause = e.cause?.code || e.cause?.message || e.name;
    steps.push({ name: 'healthz', ok: false, detail: cause });
    if (/CERT|TLS|SSL|self.signed|UNABLE_TO_VERIFY/i.test(String(cause))) reasons.push(`TLS 校验失败：${cause}`);
    else if (/ENOTFOUND|getaddrinfo/i.test(String(cause))) reasons.push(`域名解析失败：${cause}`);
    else if (/ECONNREFUSED/i.test(String(cause))) reasons.push('连接被拒绝：端口未监听或服务未启动');
    else if (/Timeout|Abort/i.test(String(cause))) reasons.push('连接超时：请检查网络与防火墙');
    else reasons.push(`无法连接：${cause}`);
    return { ok: false, url: target, steps, reasons };
  }

  // 2) 认证预检
  const t1 = Date.now();
  try {
    const headers: Record<string, string> = opts.token ? { authorization: `Bearer ${opts.token}` } : {};
    const res = await fetchImpl(`${target}/api/auth/status`, { headers, signal: AbortSignal.timeout(timeout) });
    const ms = Date.now() - t1;
    if (!res.ok) {
      steps.push({ name: 'auth', ok: false, detail: `HTTP ${res.status}`, ms });
      reasons.push(`认证预检失败：HTTP ${res.status}（该地址可能不是 NexusControl 服务）`);
    } else {
      const body = (await res.json().catch(() => ({}))) as { initialized?: boolean; service?: string };
      const isNexus = body.service === 'nexuscontrol' || typeof body.initialized === 'boolean';
      steps.push({ name: 'auth', ok: isNexus, detail: isNexus ? (body.initialized ? '需要登录认证' : '服务尚未初始化') : '返回结构不符', ms });
      if (!isNexus) reasons.push('认证预检失败：目标不是 NexusControl 实例');
    }
  } catch (err) {
    steps.push({ name: 'auth', ok: false, detail: (err as Error).message });
    reasons.push(`认证预检失败：${(err as Error).message}`);
  }

  // 3) TLS 校验结果（https 且能连上即证书链通过）
  if (base.protocol === 'https:') {
    steps.push({ name: 'tls', ok: true, detail: 'TLS 握手与证书校验通过' });
  } else {
    steps.push({ name: 'tls', ok: true, detail: 'HTTP 明文连接（仅建议本机/内网使用）' });
  }

  return { ok: reasons.length === 0, url: target, steps, reasons };
}
