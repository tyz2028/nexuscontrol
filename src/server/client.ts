import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, readBody } from './http.js';

export interface ClientProxyOptions {
  webDir: string;
  port?: number;
  bind?: string;
  defaultTarget?: string;
}

export function normalizeServerUrl(raw: string): string {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s) throw new HttpError(400, 'BAD_TARGET', '请填写服务端地址，例如 http://192.168.1.10:8080');
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    throw new HttpError(400, 'BAD_TARGET', '服务端地址格式不正确');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HttpError(400, 'BAD_TARGET', '服务端地址仅支持 http 或 https');
  }
  return u.toString().replace(/\/+$/, '');
}

function targetFromCookie(cookie: string | undefined): string | undefined {
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'nc_target') {
      try {
        return Buffer.from(v.join('='), 'base64url').toString('utf8');
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** 轻客户端：本地只托管静态登录页与代理请求，不持有本地数据库，可连接任意远端服务端或本机内置运行时 */
export function createClientProxy(opts: ClientProxyOptions) {
  let defaultTarget = opts.defaultTarget ? normalizeServerUrl(opts.defaultTarget) : undefined;

  const resolveTarget = (req: http.IncomingMessage): string | undefined => {
    const headerTarget = req.headers['x-nexus-target'];
    if (typeof headerTarget === 'string' && headerTarget.trim()) {
      try {
        return normalizeServerUrl(headerTarget);
      } catch {
        /* fall through */
      }
    }
    const cookieTarget = targetFromCookie(req.headers.cookie);
    if (cookieTarget) {
      try {
        return normalizeServerUrl(cookieTarget);
      } catch {
        /* fall through */
      }
    }
    return defaultTarget;
  };

  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };

  const serveStatic = (res: http.ServerResponse, pathname: string) => {
    let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (rel === 'device') rel = 'index.html';
    if (!/^(index\.html|assets\/[a-zA-Z0-9_.-]+|icons\/[a-zA-Z0-9_.-]+|sw\.js|manifest\.webmanifest)$/.test(rel)) {
      rel = 'index.html';
    }
    const full = path.resolve(opts.webDir, rel);
    if (!full.startsWith(path.resolve(opts.webDir)) || !fs.existsSync(full)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(full);
    res.writeHead(200, {
      'content-type': mime[ext] ?? 'application/octet-stream',
      'cache-control': ext === '.html' || full.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600',
      'service-worker-allowed': '/',
    });
    fs.createReadStream(full).pipe(res);
  };

  const proxyHttp = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer, target: string) => {
    const u = new URL(target);
    const mod = u.protocol === 'https:' ? https : http;
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['x-nexus-target'];
    headers.host = u.host;
    if (headers.origin) headers.origin = u.origin;
    if (body.length) headers['content-length'] = String(body.length);

    const upstream = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: (u.pathname === '/' ? '' : u.pathname) + (req.url ?? '/'),
        headers,
        timeout: 0,
      },
      (upRes) => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['transfer-encoding'];
        delete outHeaders.connection;
        // 去除 upstream 的 Secure/SameSite 限制以便在局域网 http 客户端壳内回种会话 cookie
        if (outHeaders['set-cookie']) {
          outHeaders['set-cookie'] = (Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']]).map((c) =>
            String(c).replace(/;\s*Secure/gi, '').replace(/Domain=[^;]+;?/gi, ''),
          );
        }
        res.writeHead(upRes.statusCode ?? 502, outHeaders);
        upRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'UPSTREAM_UNREACHABLE', message: `无法连接服务端：${(err as Error).message}` } }));
      } else {
        res.end();
      }
    });
    if (body.length) upstream.write(body);
    upstream.end();
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (url.pathname === '/__client/config') {
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ clientMode: true, target: resolveTarget(req) ?? null }));
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const target = body.target ? normalizeServerUrl(String(body.target)) : undefined;
          if (body.persistDefault && target) defaultTarget = target;
          const cookie = target
            ? `nc_target=${Buffer.from(target, 'utf8').toString('base64url')}; Path=/; SameSite=Lax; Max-Age=2592000`
            : 'nc_target=; Path=/; Max-Age=0';
          // 验证目标可达（healthz），避免填错地址后所有请求 502
          let reachable: boolean | undefined;
          if (target && body.check !== false) {
            try {
              const r = await fetch(`${target}/healthz`, { signal: AbortSignal.timeout(5000) });
              reachable = r.ok;
            } catch {
              reachable = false;
            }
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': cookie });
          res.end(JSON.stringify({ ok: true, clientMode: true, target: target ?? null, reachable }));
          return;
        }
      }

      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/') || url.pathname === '/healthz') {
        const target = resolveTarget(req);
        if (!target) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 'NO_SERVER_TARGET', message: '请先选择或填写服务端地址' } }));
          return;
        }
        const body = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, 32 * 1024 * 1024);
        proxyHttp(req, res, body, target);
        return;
      }

      serveStatic(res, url.pathname);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: err instanceof HttpError ? err.code : 'BAD_REQUEST', message: (err as Error).message } }));
    }
  });

  // WebSocket 透传（远程 Web 终端）
  server.on('upgrade', (req, clientSocket, head) => {
    const target = resolveTarget(req);
    if (!target) {
      clientSocket.destroy();
      return;
    }
    const u = new URL(target);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const upstream = net.connect(port, u.hostname, () => {
      const pathPart = (u.pathname === '/' ? '' : u.pathname) + (req.url ?? '/');
      const headers: string[] = [`GET ${pathPart} HTTP/1.1`, `Host: ${u.host}`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === 'host') continue;
        if (Array.isArray(v)) v.forEach((val) => headers.push(`${k}: ${val}`));
        else if (v !== undefined) headers.push(`${k}: ${v}`);
      }
      upstream.write(headers.join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  return {
    server,
    start(): Promise<{ port: number; url: string }> {
      const bind = opts.bind ?? '127.0.0.1';
      const port = opts.port ?? 8081;
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, bind, () => {
          const addr = server.address();
          const actual = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: actual, url: `http://${bind === '0.0.0.0' ? '127.0.0.1' : bind}:${actual}` });
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
