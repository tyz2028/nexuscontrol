import fs from 'node:fs';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { EventBus } from './events.js';
import { Faults } from './fault.js';
import { nowIso } from './util.js';

export interface TunnelStatus {
  state: 'stopped' | 'starting' | 'running' | 'error';
  url: string | null;
  error: string | null;
  binary: string | null;
  installed: boolean;
  starting: boolean;
  startedAt: string | null;
  localPort: number;
}

const ASSETS: Record<string, string> = {
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
  'linux-arm': 'cloudflared-linux-arm',
  'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
  'win32-x64': 'cloudflared-windows-amd64.exe',
};

/**
 * 内置 cloudflared 免登录隧道（quick tunnel）：
 * 自动探测 / 按需下载 cloudflared → `cloudflared tunnel --url http://127.0.0.1:<port>`
 * → 从输出解析 https://*.trycloudflare.com 公网地址。
 */
export class TunnelService {
  private child?: ChildProcess;
  private url: string | null = null;
  private error: string | null = null;
  private state: TunnelStatus['state'] = 'stopped';
  private startedAt: string | null = null;
  private downloading = false;
  private logTail: string[] = [];

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly bus: EventBus,
    private readonly faults: Faults,
    private readonly localPort: () => number,
  ) {}

  private emit(): void {
    this.bus.publish('tunnel_status', { ...this.status() } as unknown as Record<string, unknown>);
  }

  private binPath(): string {
    if (this.cfg.cloudflaredPath) return this.cfg.cloudflaredPath;
    const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    return path.join(this.cfg.dataDir, 'bin', exe);
  }

  /** 查找可用二进制：配置路径 → 数据目录内置 → PATH 中的 cloudflared */
  resolveBinary(): string | null {
    const candidates = [this.cfg.cloudflaredPath, this.binPath()].filter(Boolean) as string[];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    if (process.platform !== 'win32') {
      for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
        const p = path.join(dir, 'cloudflared');
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }

  status(): TunnelStatus {
    const binary = this.resolveBinary();
    return {
      state: this.state,
      url: this.url,
      error: this.error,
      binary,
      installed: Boolean(binary),
      starting: this.state === 'starting' || this.downloading,
      startedAt: this.startedAt,
      localPort: this.localPort(),
    };
  }

  /** 下载 cloudflared 到数据目录（无需登录，来自 GitHub Releases 官方二进制） */
  async installBinary(): Promise<string> {
    const asset = ASSETS[`${process.platform}-${process.arch}`];
    if (!asset) throw new Error(`当前平台 ${process.platform}/${process.arch} 没有预编译的 cloudflared，请手动安装并设置 NEXUS_CLOUDFLARED_PATH`);
    const dest = this.binPath();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.downloading = true;
    this.error = null;
    try {
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`下载 cloudflared 失败：HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100_000) throw new Error('下载的 cloudflared 文件异常（体积过小）');
      if (asset.endsWith('.tgz')) {
        // macOS 产物为 tar.gz，解出其中的 cloudflared
        const { extractTarGz } = await import('./sign.js');
        const tmp = `${dest}.tmp-${Date.now()}`;
        fs.mkdirSync(tmp, { recursive: true });
        const entries = extractTarGz(buf, tmp);
        const found = entries.find((e) => path.basename(e.name) === 'cloudflared') ?? entries[0];
        if (!found) throw new Error('macOS 压缩包中未找到 cloudflared');
        fs.writeFileSync(dest, found.data);
        fs.rmSync(tmp, { recursive: true, force: true });
      } else {
        fs.writeFileSync(dest, buf);
      }
      if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
      return dest;
    } catch (err) {
      this.error = (err as Error).message;
      throw err;
    } finally {
      this.downloading = false;
    }
  }

  async start(opts: { autoInstall?: boolean } = {}): Promise<TunnelStatus> {
    if (this.faults.has('tunnel_down')) {
      this.state = 'error';
      this.error = '故障注入：tunnel_down';
      this.emit();
      throw new Error(this.error);
    }
    if (this.state === 'running' && this.child) return this.status();
    if (this.state === 'starting') return this.status();
    let binary = this.resolveBinary();
    if (!binary) {
      if (opts.autoInstall === false) {
        this.state = 'error';
        this.error = '未找到 cloudflared，请先安装或点击“下载内置 cloudflared”';
        this.emit();
        throw new Error(this.error);
      }
      binary = await this.installBinary();
    }
    const port = this.localPort();
    if (!port) throw new Error('服务尚未开始监听端口');
    this.state = 'starting';
    this.error = null;
    this.url = null;
    this.startedAt = nowIso();
    this.logTail = [];
    this.emit();

    const args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate', '--protocol', 'http2'];
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    this.child = child;

    return await new Promise<TunnelStatus>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.state = 'error';
        this.error = `cloudflared 启动超时（30s）：${this.logTail.slice(-3).join(' | ') || '无输出'}`;
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        this.child = undefined;
        this.emit();
        reject(new Error(this.error));
      }, 30_000);
      timer.unref?.();
      const onData = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          this.logTail.push(line.trim().slice(0, 300));
          if (this.logTail.length > 30) this.logTail.shift();
          const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(line);
          if (m && !done) {
            done = true;
            clearTimeout(timer);
            this.url = m[0];
            this.state = 'running';
            this.startedAt = nowIso();
            this.emit();
            resolve(this.status());
          }
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.state = 'error';
        this.error = `cloudflared 启动失败：${err.message}`;
        this.child = undefined;
        this.emit();
        reject(new Error(this.error));
      });
      child.on('close', (code) => {
        if (this.child === child) this.child = undefined;
        if (!done) {
          done = true;
          clearTimeout(timer);
          this.state = 'error';
          this.error = `cloudflared 退出（code=${code}）：${this.logTail.slice(-2).join(' | ')}`;
          this.emit();
          reject(new Error(this.error));
        } else if (this.state === 'running') {
          // 运行中意外退出
          this.state = 'error';
          this.url = null;
          this.error = `cloudflared 已退出（code=${code}）`;
          this.emit();
        }
      });
    });
  }

  stop(): void {
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      this.child = undefined;
    }
    this.state = 'stopped';
    this.url = null;
    this.startedAt = null;
    this.emit();
  }

  async autoStart(): Promise<void> {
    if (!this.cfg.tunnelAutostart) return;
    try {
      await this.start({ autoInstall: true });
    } catch (err) {
      this.error = (err as Error).message;
      this.state = 'error';
    }
  }

  logs(): string[] {
    return [...this.logTail];
  }
}
