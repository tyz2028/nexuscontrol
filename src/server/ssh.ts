import net from 'node:net';
import { Client, ConnectConfig } from 'ssh2';
import { Db } from './db.js';
import { encryptGcm, decryptGcm } from './crypto.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';

export interface SshHostRow {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_type: 'password' | 'privateKey';
  credential_encrypted: string;
  forwards: string;
  tags: string;
  status: string;
  last_check_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SshPublicHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: string;
  forwards: { localPort: number; remoteHost: string; remotePort: number }[];
  tags: string[];
  status: string;
  lastCheckAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ForwardInfo {
  id: string;
  hostId: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  active: boolean;
  error?: string;
  createdAt: string;
}

interface ActiveForward extends ForwardInfo {
  server: net.Server;
  client: Client;
}

function toPublic(r: SshHostRow): SshPublicHost {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    username: r.username,
    authType: r.auth_type,
    forwards: parseJson(r.forwards, []),
    tags: parseJson(r.tags, []),
    status: r.status,
    lastCheckAt: r.last_check_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** SSH 主机管理与连接复用（exec / 端口转发），凭证以 AES-256-GCM 静态加密 */
export class SshService {
  private active = new Map<string, ActiveForward>();

  constructor(private readonly db: Db) {}

  list(): SshPublicHost[] {
    return this.db.read((d) => d.prepare('SELECT * FROM ssh_hosts ORDER BY created_at DESC').all() as SshHostRow[]).map(toPublic);
  }

  getRow(id: string): SshHostRow {
    const row = this.db.read((d) => d.prepare('SELECT * FROM ssh_hosts WHERE id = ?').get(id) as SshHostRow | undefined);
    if (!row) throw new Error(`SSH 主机 ${id} 不存在`);
    return row;
  }

  async save(
    input: { id?: string; name?: string; host?: string; port?: number; username?: string; authType?: 'password' | 'privateKey'; credential?: string; forwards?: SshPublicHost['forwards']; tags?: string[] },
    dek: Buffer,
    keyVersion: number,
  ): Promise<SshPublicHost> {
    const id = input.id || uuid('ssh');
    const existing = input.id ? this.db.read((d) => d.prepare('SELECT * FROM ssh_hosts WHERE id = ?').get(input.id) as SshHostRow | undefined) : undefined;
    if (input.id && !existing) throw new Error(`SSH 主机 ${input.id} 不存在`);
    const host = String(input.host ?? existing?.host ?? '').trim();
    if (!host) throw new Error('主机地址不能为空');
    const port = Number(input.port ?? existing?.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口非法');
    const username = String(input.username ?? existing?.username ?? '').trim();
    if (!username) throw new Error('用户名不能为空');
    const authType = (input.authType ?? existing?.auth_type ?? 'password') as 'password' | 'privateKey';
    if (authType !== 'password' && authType !== 'privateKey') throw new Error('认证方式仅支持 password / privateKey');
    let credentialEncrypted = existing?.credential_encrypted ?? '';
    if (input.credential !== undefined) {
      if (!input.credential) throw new Error('凭证不能为空');
      credentialEncrypted = encryptGcm(dek, input.credential, keyVersion, 'ssh.credential');
    }
    if (!credentialEncrypted) throw new Error('缺少凭证');
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO ssh_hosts (id, name, host, port, username, auth_type, credential_encrypted, forwards, tags, status, last_check_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, host=excluded.host, port=excluded.port, username=excluded.username,
             auth_type=excluded.auth_type, credential_encrypted=excluded.credential_encrypted, forwards=excluded.forwards, tags=excluded.tags,
             updated_at=excluded.updated_at`,
        )
        .run(
          id,
          String(input.name ?? existing?.name ?? `${username}@${host}`),
          host,
          port,
          username,
          authType,
          credentialEncrypted,
          safeJson(input.forwards ?? parseJson(existing?.forwards, [])),
          safeJson(input.tags ?? parseJson(existing?.tags, [])),
          existing?.status ?? 'unknown',
          existing?.last_check_at ?? null,
          existing?.created_at ?? now,
          now,
        ),
    );
    return toPublic(this.getRow(id));
  }

  async remove(id: string): Promise<void> {
    for (const f of [...this.active.values()].filter((x) => x.hostId === id)) this.stopForward(f.id);
    await this.db.write((d) => d.prepare('DELETE FROM ssh_hosts WHERE id = ?').run(id));
  }

  private connectConfig(row: SshHostRow, dek: Buffer): ConnectConfig {
    const credential = decryptGcm(dek, row.credential_encrypted, 'ssh.credential');
    return {
      host: row.host,
      port: row.port,
      username: row.username,
      password: row.auth_type === 'password' ? credential : undefined,
      privateKey: row.auth_type === 'privateKey' ? credential : undefined,
      readyTimeout: 8000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
    };
  }

  private async connect(row: SshHostRow, dek: Buffer): Promise<Client> {
    return await new Promise<Client>((resolve, reject) => {
      const client = new Client();
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error('连接超时（8s）'));
      }, 9000);
      client.once('ready', () => {
        clearTimeout(timer);
        resolve(client);
      });
      client.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      try {
        client.connect(this.connectConfig(row, dek));
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  private async setStatus(id: string, status: string, error: string | null): Promise<void> {
    await this.db.write((d) => d.prepare('UPDATE ssh_hosts SET status = ?, last_check_at = ?, last_error = ? WHERE id = ?').run(status, nowIso(), error, id));
  }

  async test(id: string, dek: Buffer): Promise<{ ok: boolean; ms: number; error?: string }> {
    const row = this.getRow(id);
    const start = Date.now();
    try {
      const client = await this.connect(row, dek);
      client.end();
      await this.setStatus(id, 'online', null);
      return { ok: true, ms: Date.now() - start };
    } catch (err) {
      const msg = (err as Error).message;
      await this.setStatus(id, 'offline', msg);
      return { ok: false, ms: Date.now() - start, error: msg };
    }
  }

  async exec(id: string, dek: Buffer, command: string, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
    if (!command || command.length > 4000) throw new Error('命令不能为空且不超过 4000 字符');
    const row = this.getRow(id);
    const start = Date.now();
    const client = await this.connect(row, dek);
    try {
      return await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          client.end();
          resolve({ code: null, stdout, stderr: `${stderr}\n[执行超时]`.trim(), ms: Date.now() - start });
        }, timeoutMs);
        client.exec(command, (err, stream) => {
          if (err) {
            clearTimeout(timer);
            done = true;
            client.end();
            reject(err);
            return;
          }
          stream.on('data', (c: Buffer) => {
            if (stdout.length < 256 * 1024) stdout += c.toString('utf8');
          });
          stream.stderr.on('data', (c: Buffer) => {
            if (stderr.length < 256 * 1024) stderr += c.toString('utf8');
          });
          stream.on('close', (code: number | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            client.end();
            resolve({ code: code ?? null, stdout, stderr, ms: Date.now() - start });
          });
        });
      });
    } catch (err) {
      client.end();
      throw err;
    }
  }

  async startForward(id: string, dek: Buffer, spec: { localPort?: number; remoteHost: string; remotePort: number }, bindHost = '127.0.0.1'): Promise<ForwardInfo> {
    const row = this.getRow(id);
    const remoteHost = String(spec.remoteHost || '').trim();
    const remotePort = Number(spec.remotePort);
    if (!remoteHost || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new Error('转发目标非法');
    const client = await this.connect(row, dek);
    const server = net.createServer();
    const localPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(spec.localPort ?? 0), bindHost, () => resolve((server.address() as net.AddressInfo).port));
    });
    const forwardId = uuid('fwd');
    server.on('connection', (socket) => {
      client.forwardOut('127.0.0.1', socket.remotePort ?? 0, remoteHost, remotePort, (err, stream) => {
        if (err) {
          socket.destroy();
          return;
        }
        socket.pipe(stream).pipe(socket);
        socket.on('error', () => stream.destroy());
        stream.on('error', () => socket.destroy());
      });
    });
    client.on('close', () => {
      server.close();
      const f = this.active.get(forwardId);
      if (f) f.active = false;
    });
    client.on('error', () => undefined);
    const info: ActiveForward = { id: forwardId, hostId: id, localPort, remoteHost, remotePort, active: true, createdAt: nowIso(), server, client };
    this.active.set(forwardId, info);
    const stored = parseJson<{ localPort: number; remoteHost: string; remotePort: number }[]>(row.forwards, []);
    stored.push({ localPort, remoteHost, remotePort });
    await this.db.write((d) => d.prepare('UPDATE ssh_hosts SET forwards = ?, updated_at = ? WHERE id = ?').run(safeJson(stored), nowIso(), id));
    return this.publicForward(info);
  }

  private publicForward(f: ActiveForward): ForwardInfo {
    return { id: f.id, hostId: f.hostId, localPort: f.localPort, remoteHost: f.remoteHost, remotePort: f.remotePort, active: f.active, error: f.error, createdAt: f.createdAt };
  }

  stopForward(id: string): boolean {
    const f = this.active.get(id);
    if (!f) return false;
    try {
      f.server.close();
      f.client.end();
    } catch {
      /* ignore */
    }
    this.active.delete(id);
    return true;
  }

  forwards(): ForwardInfo[] {
    return [...this.active.values()].map((f) => this.publicForward(f));
  }

  closeAll(): void {
    for (const id of [...this.active.keys()]) this.stopForward(id);
  }
}
