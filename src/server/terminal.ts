import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { WebSocketServer, WebSocket } from 'ws';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { EventBus } from './events.js';
import { nowIso, uuid } from './util.js';

interface SessionInfo {
  userId: number;
  sessionId: string;
  kind: 'session' | 'device';
}

interface ActiveTerminal {
  id: string;
  ws: WebSocket;
  proc: ChildProcess;
  kind: 'shell' | 'command';
  target: string;
  startedAt: string;
  chunks: string[];
  bytes: number;
  ended: boolean;
  timer: NodeJS.Timeout;
}

function parseCookie(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * 终端服务：WebSocket 双向终端（无 PTY 的管道降级模式），支持一次性命令执行与日志留存。
 * 鉴权：复用会话 Cookie（HttpOnly），升级请求校验同源 Origin。
 */
export class TerminalService {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private sessions = new Map<string, ActiveTerminal>();
  private history: { id: string; kind: string; target: string; startedAt: string; endedAt: string | null; exitCode: number | null; bytes: number }[] = [];

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly bus: EventBus,
    private readonly validate: (token: string | undefined) => SessionInfo | undefined,
  ) {}

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== '/ws/terminal') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const token = parseCookie(req.headers.cookie).nexus_session;
      const session = this.validate(token);
      if (!session) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      // 跨站 WebSocket 防护：带 Origin 时必须与 Host 一致
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          socket.destroy();
          return;
        }
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
  }

  private onConnection(ws: WebSocket): void {
    let active: ActiveTerminal | undefined;
    const send = (obj: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };
    const start = (kind: 'shell' | 'command', command?: string) => {
      if (active) return;
      const id = uuid('term');
      const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
      const args = kind === 'command' ? (process.platform === 'win32' ? ['/d', '/s', '/c', String(command ?? '')] : ['-lc', String(command ?? '')]) : process.platform === 'win32' ? [] : ['-i'];
      const proc = spawn(shell, args, {
        cwd: this.cfg.dataDir,
        env: { ...process.env, TERM: 'xterm-256color', NEXUS_TERM: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const t: ActiveTerminal = {
        id,
        ws,
        proc,
        kind,
        target: kind === 'command' ? String(command ?? '').slice(0, 200) : shell,
        startedAt: nowIso(),
        chunks: [],
        bytes: 0,
        ended: false,
        timer: setTimeout(() => {
          send({ type: 'exit', reason: 'idle_timeout' });
          cleanup(null, 'idle_timeout');
        }, 15 * 60_000),
      };
      t.timer.unref?.();
      active = t;
      this.sessions.set(id, t);
      send({ type: 'ready', id, shell, cwd: this.cfg.dataDir, mode: 'pipe', kind, lineMode: kind === 'shell' && process.platform !== 'win32' });
      const onOut = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        t.bytes += chunk.length;
        if (t.bytes <= 256 * 1024) t.chunks.push(text);
        send({ type: 'output', data: text });
      };
      proc.stdout?.on('data', onOut);
      proc.stderr?.on('data', onOut);
      proc.on('error', (err) => {
        send({ type: 'output', data: `\r\n[启动失败] ${err.message}\r\n` });
        cleanup(null, err.message);
      });
      proc.on('close', (code) => cleanup(code ?? null));
    };
    const cleanup = (code: number | null, reason?: string) => {
      if (!active || active.ended) return;
      const t = active;
      t.ended = true;
      clearTimeout(t.timer);
      this.sessions.delete(t.id);
      const log = t.chunks.join('').slice(0, 200 * 1024);
      const endedAt = nowIso();
      this.db
        .write((d) =>
          d
            .prepare('INSERT INTO terminal_logs (id, kind, target, started_at, ended_at, exit_code, bytes, log) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(t.id, t.kind, t.target, t.startedAt, endedAt, code, t.bytes, log),
        )
        .catch(() => undefined);
      this.history.unshift({ id: t.id, kind: t.kind, target: t.target, startedAt: t.startedAt, endedAt, exitCode: code, bytes: t.bytes });
      if (this.history.length > 50) this.history.pop();
      send({ type: 'exit', code, reason, id: t.id });
      this.bus.publish('terminal_exit', { id: t.id, code, kind: t.kind });
      active = undefined;
    };
    ws.on('message', (raw) => {
      let msg: { type?: string; data?: string; command?: string; cols?: number; rows?: number };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'start') {
        start('shell');
      } else if (msg.type === 'exec') {
        if (active) {
          send({ type: 'error', message: '已有终端会话在运行' });
          return;
        }
        start('command', msg.command ?? '');
      } else if (msg.type === 'input') {
        if (active && active.kind === 'shell' && !active.ended) {
          active.proc.stdin?.write(String(msg.data ?? ''));
        }
      } else if (msg.type === 'resize') {
        // 管道模式不支持 PTY 窗口大小调整，忽略
      } else if (msg.type === 'signal') {
        if (active && !active.ended) active.proc.kill(msg.data === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
      } else if (msg.type === 'close') {
        if (active && !active.ended) active.proc.kill('SIGTERM');
        ws.close();
      }
    });
    ws.on('close', () => {
      if (active && !active.ended) {
        try {
          active.proc.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      }
    });
    ws.on('error', () => undefined);
    send({ type: 'hello', hint: '发送 {"type":"start"} 打开 shell，或 {"type":"exec","command":"ls"} 执行一次性命令' });
  }

  logs(limit = 50) {
    return this.db.read((d) =>
      d
        .prepare('SELECT id, kind, target, started_at, ended_at, exit_code, bytes, substr(log, 1, 4000) AS preview FROM terminal_logs ORDER BY started_at DESC LIMIT ?')
        .all(limit) as { id: string; kind: string; target: string; started_at: string; ended_at: string | null; exit_code: number | null; bytes: number; preview: string }[],
    );
  }

  logDetail(id: string) {
    return this.db.read((d) => d.prepare('SELECT * FROM terminal_logs WHERE id = ?').get(id)) as { id: string; kind: string; target: string; started_at: string; ended_at: string | null; exit_code: number | null; bytes: number; log: string } | undefined;
  }

  activeCount(): number {
    return this.sessions.size;
  }

  closeAll(): void {
    for (const t of this.sessions.values()) {
      try {
        t.proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      t.ended = true;
      clearTimeout(t.timer);
      try {
        t.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
    this.wss.close();
  }
}
