// Vercel Serverless Function：NexusControl 无状态反向代理入口
// 说明：Vercel Functions 没有持久本地磁盘/SQLite，也不允许常驻子进程与 PTY。
// 因此本入口将控制台、API、模型网关与 Webhook 流量完整转发到常驻源站 NEXUS_SERVER_URL。
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function resolveUpstreamUrl(reqUrl: string | undefined, baseEnv?: string): string | null {
  const raw = (baseEnv ?? process.env.NEXUS_SERVER_URL ?? '').trim();
  if (!raw) return null;
  const base = raw.replace(/\/+$/, '');
  return `${base}${reqUrl && reqUrl.startsWith('/') ? reqUrl : '/' + (reqUrl || '')}`;
}

const GUIDE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NexusControl · Vercel 网关已就绪</title>
<style>body{font-family:system-ui,-apple-system,"PingFang SC",sans-serif;background:#f7f9fc;color:#16243a;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
.card{max-width:680px;background:#fff;border:1px solid #dde5f2;border-radius:16px;padding:32px;box-shadow:0 12px 32px rgba(23,52,96,.08)}
code,pre{background:#eef4fc;border-radius:8px;padding:2px 6px;font-family:ui-monospace,monospace}pre{padding:14px;overflow:auto;font-size:13px}
a{color:#2679d8}li{margin:8px 0;line-height:1.6}</style></head>
<body><div class="card"><h1 style="margin-top:0">NexusControl Vercel 入口已部署</h1>
<p>当前函数已上线，但尚未配置上游常驻服务端环境变量 <b>NEXUS_SERVER_URL</b>。</p>
<p><b>为什么需要一个常驻源站？</b> NexusControl 完整服务端依赖本地 SQLite 文件、PTY 终端、编码 Agent 子进程与长连接守护，而 Vercel Functions 的文件系统是临时的且进程会在请求后回收。因此 Vercel 版采用「Serverless 反向代理 + 常驻源站」架构。</p>
<ol>
<li>先在任意 VPS、NAS、Docker 主机或 Cloudflare Containers 启动 NexusControl：<pre>docker run -d --name nexuscontrol -p 8080:8080 -v nexus_data:/data ghcr.io/tyz2028/nexuscontrol:latest</pre></li>
<li>将源站暴露为 HTTPS 地址（例如通过 Cloudflare Tunnel 或反向代理）。</li>
<li>在 Vercel 项目的 <b>Settings → Environment Variables</b> 添加 <code>NEXUS_SERVER_URL</code>（例如 <code>https://nexus.yourdomain.com</code>）。</li>
<li>重新部署（Redeploy）后访问本域名即可直接使用完整控制台、模型网关与实时日志。</li>
</ol>
<p><a href="https://github.com/tyz2028/nexuscontrol/blob/main/docs/cloudflare-and-vercel.md">查看完整部署文档</a></p>
</div></body></html>`;

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  const upstream = resolveUpstreamUrl(req.url);
  if (!upstream) {
    const wantsHtml = String(req.headers.accept || '').includes('text/html') && !req.url?.startsWith('/api/');
    res.statusCode = 503;
    res.setHeader('content-type', wantsHtml ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8');
    if (wantsHtml) {
      res.end(GUIDE_HTML);
    } else {
      res.end(JSON.stringify({
        ok: false,
        code: 'NEXUS_SERVER_URL_MISSING',
        error: 'Vercel 网关未配置 NEXUS_SERVER_URL 环境变量。请在 Vercel 项目设置中添加常驻 NexusControl 服务端地址并重新部署。',
        docs: 'https://github.com/tyz2028/nexuscontrol/blob/main/docs/cloudflare-and-vercel.md',
      }));
    }
    return;
  }

  let target: URL;
  try {
    const baseOnly = (process.env.NEXUS_SERVER_URL || '').trim().replace(/\/+$/, '');
    target = new URL(baseOnly);
  } catch {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, code: 'INVALID_SERVER_URL', error: 'NEXUS_SERVER_URL 不是合法 URL' }));
    return;
  }

  const isHttps = target.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: target.host };
  delete headers['x-forwarded-host'];
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || 'https');

  // Vercel 在部分运行时会预解析 JSON body；若存在则重新序列化并修正 content-length
  let bodyToWrite: string | Buffer | null = null;
  const anyReq = req as IncomingMessage & { body?: unknown };
  if (anyReq.body !== undefined && anyReq.body !== null && typeof anyReq.body === 'object' && Buffer.isBuffer(anyReq.body) === false) {
    bodyToWrite = JSON.stringify(anyReq.body);
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(bodyToWrite));
  } else if (Buffer.isBuffer(anyReq.body)) {
    bodyToWrite = anyReq.body;
    headers['content-length'] = String(bodyToWrite.length);
  }

  const proxyReq = lib.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: `${target.pathname === '/' ? '' : target.pathname}${req.url || '/'}`,
    headers,
    timeout: 300_000,
  }, (proxyRes) => {
    res.statusCode = proxyRes.statusCode || 502;
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (['transfer-encoding', 'connection', 'keep-alive', 'content-length'].includes(lower)) continue;
      try { res.setHeader(k, v); } catch { /* ignore */ }
    }
    // 保持 SSE 与流式响应实时性
    res.setHeader('cache-control', proxyRes.headers['cache-control'] || 'no-cache');
    proxyRes.pipe(res);
  });

  proxyReq.on('timeout', () => { proxyReq.destroy(new Error('upstream timeout')); });
  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('content-type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify({ ok: false, code: 'UPSTREAM_UNREACHABLE', error: `无法连接常驻源站 ${target.origin}：${err.message}` }));
  });

  res.on('close', () => { if (!res.writableEnded) proxyReq.destroy(); });
  if (bodyToWrite !== null) {
    proxyReq.end(bodyToWrite);
  } else {
    req.pipe(proxyReq);
  }
}
