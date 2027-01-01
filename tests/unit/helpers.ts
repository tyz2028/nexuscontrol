import { createApp, App } from '../../src/server/app.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TestCtx {
  app: App;
  base: string;
  dir: string;
  close: () => Promise<void>;
}

export async function startTestApp(extra: Record<string, unknown> = {}): Promise<TestCtx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-'));
  const app = await createApp({
    dataDir: dir,
    port: 0,
    bind: '127.0.0.1',
    mode: 'local',
    retryBaseMs: 5,
    faults: new Set<string>(),
    env: {},
    ...extra,
  });
  const { url } = await app.start();
  return {
    app,
    base: url,
    dir,
    close: async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function req(base: string, method: string, p: string, opts: { body?: unknown; token?: string; headers?: Record<string, string>; raw?: BodyInit } = {}): Promise<{ status: number; json: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  else headers['x-nexus-csrf'] = '1';
  let body: BodyInit | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 响应 */
  }
  return { status: res.status, json, text, headers: res.headers };
}

export async function setupAndLogin(base: string, password = 'TestPass2027'): Promise<{ token: string; recoveryCode: string }> {
  const res = await req(base, 'POST', '/api/auth/setup', { body: { password } });
  if (res.status !== 201) throw new Error(`setup failed: ${res.status} ${res.text}`);
  return { token: res.json.token, recoveryCode: res.json.recoveryCode };
}
