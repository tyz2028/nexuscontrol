import http from 'node:http';
import { URL } from 'node:url';

export type RouteGroup = 'public' | 'auth' | 'api' | 'webhook' | 'static';

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  requestId: string;
  ip: string;
  body: Buffer;
  json: any;
  auth?: { userId: number; sessionId: string; kind: 'session' | 'device'; label?: string };
  actor: string;
  state: Record<string, unknown>;
  /** 辅助响应方法 */
  send(status: number, body: string | Buffer, headers?: Record<string, string>): void;
  jsonRes(status: number, data: unknown, headers?: Record<string, string>): void;
  error(status: number, code: string, message: string, extra?: Record<string, unknown>): void;
}

export interface RouteDef {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  group: RouteGroup;
  handler: (ctx: Ctx) => Promise<void> | void;
  rawBody?: boolean;
}

function compile(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const regexStr = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        keys.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${regexStr}$`), keys };
}

export class Router {
  routes: RouteDef[] = [];

  add(method: string, pattern: string, group: RouteGroup, handler: RouteDef['handler'], opts: { rawBody?: boolean } = {}): void {
    const { regex, keys } = compile(pattern);
    this.routes.push({ method: method.toUpperCase(), pattern, regex, keys, group, handler, rawBody: opts.rawBody });
  }

  match(method: string, pathname: string): { route: RouteDef; params: Record<string, string> } | undefined {
    for (const route of this.routes) {
      if (route.method !== method && !(route.method === 'GET' && method === 'HEAD')) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { route, params };
    }
    return undefined;
  }
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** 读取请求体（JSON 或原始二进制），带 6MB 上限防滥用 */
export function readBody(req: http.IncomingMessage, limit = 6 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过上限'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
