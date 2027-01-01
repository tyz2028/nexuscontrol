import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';
import { canonicalize, extractTarGz, findTrustedKey, hashFileTree, verifyEd25519 } from './sign.js';
import { sha256Hex } from './crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type PluginSecurityMode = 'strict' | 'balanced' | 'developer';

export interface PluginSkill {
  name: string;
  description?: string;
  prompt?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  entry?: string;
  permissions?: string[];
  allowedHosts?: string[];
  skills?: PluginSkill[];
  /** DSH 兼容扩展字段（原样保留并透出） */
  dsh?: Record<string, unknown>;
  minAppVersion?: string;
}

export interface RegistryPlugin extends PluginManifest {
  url: string;
  sha256: string;
  signature?: string;
  keyId?: string;
}

export interface RegistryIndex {
  version: number;
  generatedAt?: string;
  plugins: RegistryPlugin[];
  keyId?: string;
  signature?: string;
}

interface PluginRow {
  id: string;
  name: string;
  version: string;
  status: string;
  manifest: string;
  checksum: string | null;
  enabled: number;
  installed_at: string;
  updated_at: string;
  source: string | null;
  package_dir: string | null;
  signature: string | null;
  key_id: string | null;
  permissions: string;
  last_error: string | null;
  last_good_version: string | null;
}

interface ApprovalRow {
  id: string;
  plugin_id: string;
  permission: string;
  action: string;
  params: string;
  status: string;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** 传给插件子进程的最小环境变量：保留 TLS 证书与代理配置，不泄露任何应用密钥 */
function childEnv(): Record<string, string> {
  const allow = ['PATH', 'NODE_ENV', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'ALL_PROXY', 'all_proxy'];
  const out: Record<string, string> = { NODE_ENV: 'production' };
  for (const k of allow) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}



export class PluginService {
  private registryCache?: { at: number; data: RegistryIndex; verified: boolean; error?: string };

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
  ) {}

  mode(): PluginSecurityMode {
    const m = this.db.get('plugin_security_mode');
    return m === 'strict' || m === 'developer' ? m : 'balanced';
  }

  async setMode(mode: PluginSecurityMode): Promise<void> {
    if (!['strict', 'balanced', 'developer'].includes(mode)) throw new HttpError(400, 'INVALID_MODE', '未知的安全模式');
    await this.db.set('plugin_security_mode', mode);
  }

  private pluginRoot(): string {
    const dir = path.join(this.cfg.dataDir, 'plugins');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private rowToJson(row: PluginRow) {
    const manifest = parseJson<PluginManifest>(row.manifest, { id: row.id, name: row.name, version: row.version });
    const approvals = this.db.read(
      (d) => (d.prepare("SELECT COUNT(*) c FROM plugin_approvals WHERE plugin_id = ? AND status = 'pending'").get(row.id) as { c: number }).c,
    );
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      status: row.status,
      enabled: Boolean(row.enabled),
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
      source: row.source,
      signed: Boolean(row.signature),
      keyId: row.key_id,
      signature: row.signature,
      permissions: parseJson<string[]>(row.permissions, []),
      lastError: row.last_error,
      lastGoodVersion: row.last_good_version,
      checksum: row.checksum,
      manifest,
      skills: manifest.skills ?? [],
      pendingApprovals: approvals,
    };
  }

  list() {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM plugins ORDER BY installed_at DESC').all() as PluginRow[]);
    return rows.map((r) => this.rowToJson(r));
  }

  get(id: string) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined);
    return row ? this.rowToJson(row) : undefined;
  }

  private async fetchRegistryUncached(): Promise<{ data: RegistryIndex; verified: boolean; error?: string }> {
    let data: RegistryIndex;
    try {
      const res = await fetch(this.cfg.pluginRegistryUrl, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = (await res.json()) as RegistryIndex;
    } catch (err) {
      return { data: { version: 0, plugins: [] }, verified: false, error: `插件市场不可用：${(err as Error).message}` };
    }
    if (!Array.isArray(data.plugins)) return { data: { version: 0, plugins: [] }, verified: false, error: '插件市场索引格式非法' };
    if (data.signature && data.keyId) {
      const key = findTrustedKey(data.keyId);
      if (!key) return { data, verified: false, error: `索引签名密钥 ${data.keyId} 不受信任或不在有效期内` };
      const ok = verifyEd25519(key.publicKey, canonicalize(data.plugins), data.signature);
      return { data, verified: ok, error: ok ? undefined : '插件市场索引签名校验失败' };
    }
    return { data, verified: false, error: '插件市场索引未签名' };
  }

  async fetchRegistry(force = false): Promise<{ plugins: RegistryPlugin[]; verified: boolean; error?: string }> {
    if (!force && this.registryCache && Date.now() - this.registryCache.at < 60_000) {
      return { plugins: this.registryCache.data.plugins, verified: this.registryCache.verified, error: this.registryCache.error };
    }
    const res = await this.fetchRegistryUncached();
    this.registryCache = { at: Date.now(), ...res };
    return { plugins: res.data.plugins, verified: res.verified, error: res.error };
  }

  private async installPackage(buffer: Buffer, opts: { source: string; expectedSha256?: string; signature?: string; keyId?: string; expectId?: string }): Promise<ReturnType<PluginService['get']>> {
    if (opts.expectedSha256 && sha256Hex(buffer) !== opts.expectedSha256) {
      throw new HttpError(400, 'CHECKSUM_MISMATCH', '插件包 SHA-256 与市场索引不一致');
    }
    const tmp = path.join(this.pluginRoot(), `.tmp-${uuid()}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      extractTarGz(buffer, tmp);
      // 兼容压缩包内多一层顶级目录
      let pkgDir = tmp;
      const top = fs.readdirSync(tmp);
      if (top.length === 1 && fs.statSync(path.join(tmp, top[0])).isDirectory()) pkgDir = path.join(tmp, top[0]);
      return await this.installFromDir(pkgDir, {
        source: opts.source,
        signature: opts.signature,
        keyId: opts.keyId,
        expectId: opts.expectId,
        moveFrom: pkgDir,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async installFromDir(
    dir: string,
    opts: { source?: string; signature?: string; keyId?: string; expectId?: string; moveFrom?: string; allowUnsigned?: boolean } = {},
  ): Promise<ReturnType<PluginService['get']>> {
    const realDir = path.resolve(dir);
    if (!fs.existsSync(realDir) || !fs.statSync(realDir).isDirectory()) throw new HttpError(400, 'PLUGIN_DIR_MISSING', '插件目录不存在');
    const manifestPath = path.join(realDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) throw new HttpError(400, 'MANIFEST_MISSING', '插件缺少 plugin.json');
    let manifest: PluginManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest;
    } catch {
      throw new HttpError(400, 'MANIFEST_INVALID', 'plugin.json 不是合法 JSON');
    }
    if (!manifest.id || !ID_RE.test(manifest.id)) throw new HttpError(400, 'MANIFEST_INVALID', '插件 id 非法（仅允许小写字母、数字、._-，2~64 位）');
    if (!manifest.name || !manifest.version) throw new HttpError(400, 'MANIFEST_INVALID', '插件 manifest 缺少 name 或 version');
    if (opts.expectId && manifest.id !== opts.expectId) throw new HttpError(400, 'MANIFEST_MISMATCH', '插件包 id 与市场索引不一致');
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions.filter((p) => typeof p === 'string') : [];
    const manifestClean: PluginManifest = { ...manifest, permissions };

    let signature = opts.signature;
    let keyId = opts.keyId;
    const sigFile = path.join(realDir, 'signature.json');
    if (!signature && fs.existsSync(sigFile)) {
      const parsed = parseJson<{ signature?: string; keyId?: string }>(fs.readFileSync(sigFile, 'utf8'), {});
      signature = parsed.signature;
      keyId = parsed.keyId;
    }
    let verified = false;
    if (signature && keyId) {
      const key = findTrustedKey(keyId);
      if (!key) throw new HttpError(400, 'UNTRUSTED_KEY', `签名密钥 ${keyId} 不受信任或不在有效期内`);
      const payload = canonicalize({ manifest: manifestClean, files: hashFileTree(realDir) });
      verified = verifyEd25519(key.publicKey, payload, signature);
      if (!verified) throw new HttpError(400, 'BAD_SIGNATURE', '插件签名校验失败');
    }
    const mode = this.mode();
    const unsignedAllowed = opts.allowUnsigned || mode === 'developer' || (mode === 'balanced' && realDir.startsWith(path.join(this.cfg.dataDir, 'plugin-dev')));
    if (!verified && !unsignedAllowed) {
      throw new HttpError(400, 'SIGNATURE_REQUIRED', `当前安全模式（${mode}）只允许安装已签名的插件；可用开发者模式或把本地插件放到数据目录 plugin-dev 下（balanced 模式）`);
    }

    const dest = path.join(this.pluginRoot(), manifest.id);
    fs.rmSync(dest, { recursive: true, force: true });
    if (opts.moveFrom) {
      // pkgDir 在临时目录内，复制后由调用方清理
      fs.cpSync(realDir, dest, { recursive: true });
    } else if (realDir !== dest) {
      fs.cpSync(realDir, dest, { recursive: true });
    }
    const checksum = sha256Hex(JSON.stringify(hashFileTree(dest)));
    const now = nowIso();
    const prev = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(manifest.id) as PluginRow | undefined);
    const safe = verified || (mode !== 'developer' ? false : true);
    const autoEnable = mode === 'balanced' ? permissions.length === 0 : mode === 'strict' ? false : true;
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO plugins (id, name, version, status, manifest, checksum, enabled, installed_at, updated_at, source, package_dir, signature, key_id, permissions, last_error, last_good_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, status=excluded.status, manifest=excluded.manifest,
             checksum=excluded.checksum, updated_at=excluded.updated_at, source=excluded.source, package_dir=excluded.package_dir,
             signature=excluded.signature, key_id=excluded.key_id, permissions=excluded.permissions, last_error=NULL,
             last_good_version=COALESCE(plugins.last_good_version, excluded.version)`,
        )
        .run(
          manifest.id,
          manifest.name,
          manifest.version,
          verified ? 'installed' : 'unsigned',
          safeJson(manifestClean),
          checksum,
          prev ? prev.enabled : autoEnable ? 1 : 0,
          prev?.installed_at ?? now,
          now,
          opts.source ?? 'dir',
          dest,
          signature ?? null,
          keyId ?? null,
          safeJson(permissions),
          prev?.version ?? null,
        ),
    );
    this.syncSkills(manifestClean);
    return this.get(manifest.id);
  }

  private syncSkills(manifest: PluginManifest): void {
    const skills = manifest.skills ?? [];
    const now = nowIso();
    this.db.write((d) => {
      d.prepare("DELETE FROM skills WHERE source = ?").run(`plugin:${manifest.id}`);
      for (const s of skills) {
        if (!s?.name) continue;
        d.prepare('INSERT OR REPLACE INTO skills (id, name, version, source, target_agent, manifest, installed_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          uuid('skill'),
          s.name,
          manifest.version,
          `plugin:${manifest.id}`,
          null,
          safeJson(s),
          now,
          'installed',
        );
      }
    });
  }

  async installFromRegistry(id: string, version?: string) {
    const reg = await this.fetchRegistry(true);
    if (reg.error) throw new HttpError(502, 'REGISTRY_UNAVAILABLE', reg.error);
    if (!reg.verified) throw new HttpError(502, 'REGISTRY_UNVERIFIED', '插件市场索引未通过签名校验');
    const entry = reg.plugins.find((p) => p.id === id && (!version || p.version === version));
    if (!entry) throw new HttpError(404, 'PLUGIN_NOT_FOUND', `市场中未找到插件 ${id}${version ? `@${version}` : ''}`);
    if (!entry.signature || !entry.keyId) throw new HttpError(400, 'SIGNATURE_REQUIRED', '市场条目缺少签名，拒绝安装');
    let buf: Buffer;
    try {
      const res = await fetch(entry.url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw new HttpError(502, 'DOWNLOAD_FAILED', `下载插件包失败：${(err as Error).message}`);
    }
    return this.installPackage(buf, { source: 'registry', expectedSha256: entry.sha256, signature: entry.signature, keyId: entry.keyId, expectId: entry.id });
  }

  async enable(id: string, enabled: boolean) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', `插件 ${id} 不存在`);
    await this.db.write((d) => d.prepare('UPDATE plugins SET enabled = ?, status = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, enabled ? (row.signature || this.mode() === 'developer' ? 'installed' : 'unsigned') : 'disabled', nowIso(), id));
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', `插件 ${id} 不存在`);
    if (row.package_dir && row.package_dir.startsWith(this.pluginRoot())) fs.rmSync(row.package_dir, { recursive: true, force: true });
    await this.db.write((d) => {
      d.prepare('DELETE FROM plugins WHERE id = ?').run(id);
      d.prepare('DELETE FROM plugin_approvals WHERE plugin_id = ?').run(id);
      d.prepare('DELETE FROM skills WHERE source = ?').run(`plugin:${id}`);
    });
  }

  // ---------------- 权限审批 ----------------
  listApprovals(limit = 100) {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM plugin_approvals ORDER BY requested_at DESC LIMIT ?').all(limit) as ApprovalRow[]);
    return rows.map((r) => ({ ...r, params: parseJson<Record<string, unknown>>(r.params, {}) }));
  }

  pendingCount(pluginId?: string): number {
    const sql = pluginId
      ? "SELECT COUNT(*) c FROM plugin_approvals WHERE status = 'pending' AND plugin_id = ?"
      : "SELECT COUNT(*) c FROM plugin_approvals WHERE status = 'pending'";
    return this.db.read((d) => (pluginId ? (d.prepare(sql).get(pluginId) as { c: number }) : (d.prepare(sql).get() as { c: number })).c);
  }

  private grants(pluginId: string): string[] {
    const rows = this.db.read(
      (d) => d.prepare("SELECT permission FROM plugin_approvals WHERE plugin_id = ? AND action = 'grant' AND status = 'approved'").all(pluginId) as { permission: string }[],
    );
    return [...new Set(rows.flatMap((r) => r.permission.split(',').map((s) => s.trim()).filter(Boolean)))];
  }

  async decideApproval(id: string, approve: boolean, decidedBy: string) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugin_approvals WHERE id = ?').get(id) as ApprovalRow | undefined);
    if (!row) throw new HttpError(404, 'APPROVAL_NOT_FOUND', '审批请求不存在');
    if (row.status !== 'pending') throw new HttpError(409, 'APPROVAL_DECIDED', '该请求已处理');
    const now = nowIso();
    await this.db.write((d) =>
      d.prepare('UPDATE plugin_approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(approve ? 'approved' : 'denied', now, decidedBy, id),
    );
    return { ok: true, id, status: approve ? 'approved' : 'denied' };
  }

  async revokeGrant(pluginId: string, permission: string): Promise<void> {
    const rows = this.db.read(
      (d) => d.prepare("SELECT id, permission FROM plugin_approvals WHERE plugin_id = ? AND action = 'grant' AND status = 'approved'").all(pluginId) as { id: string; permission: string }[],
    );
    const ids = rows.filter((r) => r.permission.split(',').map((s) => s.trim()).includes(permission)).map((r) => r.id);
    await this.db.write((d) => {
      for (const id of ids) d.prepare('DELETE FROM plugin_approvals WHERE id = ?').run(id);
    });
  }

  // ---------------- 调用 ----------------
  private async runHost(row: PluginRow, manifest: PluginManifest, tool: string, input: unknown, granted: string[]): Promise<unknown> {
    const hostPath = path.join(__dirname, 'plugin-host.mjs');
    const dir = row.package_dir ?? path.join(this.pluginRoot(), row.id);
    const req = {
      dir,
      entry: manifest.entry || 'index.js',
      tool: tool || 'default',
      input: input ?? {},
      allowNet: granted.includes('net:fetch'),
      allowedHosts: manifest.allowedHosts ?? ['*'],
    };
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${dir}`, `--allow-fs-read=${hostPath}`, hostPath], {
        cwd: dir,
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('插件执行超时（15s）'));
      }, 15_000);
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
        if (stdout.length > 2 * 1024 * 1024) child.kill('SIGKILL');
      });
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8').slice(0, 4000)));
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lines = stdout.trim().split('\n').filter(Boolean);
        const last = lines[lines.length - 1];
        if (!last) {
          reject(new Error(`插件宿主异常退出：${stderr.trim() || '无输出'}`));
          return;
        }
        try {
          const parsed = JSON.parse(last) as { ok: boolean; result?: unknown; error?: string };
          if (parsed.ok) resolve(parsed.result ?? null);
          else reject(new Error(parsed.error || '插件执行失败'));
        } catch {
          reject(new Error(`插件宿主输出非法：${last.slice(0, 200)}`));
        }
      });
      child.stdin.end(JSON.stringify(req));
    });
  }

  private logCall(pluginId: string | null, tool: string, status: string, permission: string | null, ms: number, requestId: string | null, error: string | null): void {
    this.db.write((d) =>
      d
        .prepare('INSERT INTO plugin_calls (ts, plugin_id, method, status, permission, ms, request_id, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nowIso(), pluginId, tool, status, permission, ms, requestId, error),
    );
  }

  async call(id: string, tool: string, input: unknown, opts: { requestId?: string; actor?: string } = {}): Promise<{ ok: true; result: unknown } | { ok: false; code: 'APPROVAL_REQUIRED'; approvalId: string; missing: string[] }> {
    const start = Date.now();
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', `插件 ${id} 不存在`);
    if (!row.enabled) throw new HttpError(409, 'PLUGIN_DISABLED', `插件 ${id} 未启用`);
    const manifest = parseJson<PluginManifest>(row.manifest, { id: row.id, name: row.name, version: row.version });
    const perms = parseJson<string[]>(row.permissions, []);
    const grants = this.grants(id);
    const missing = perms.filter((p) => !grants.includes(p));
    if (missing.length > 0) {
      const params = safeJson({ tool, input });
      let pending = this.db.read(
        (d) => d.prepare("SELECT * FROM plugin_approvals WHERE plugin_id = ? AND action = 'grant' AND status = 'pending' AND permission = ?").get(id, missing.join(',')) as ApprovalRow | undefined,
      );
      if (!pending) {
        const approvalId = uuid('appr');
        await this.db.write((d) =>
          d
            .prepare("INSERT INTO plugin_approvals (id, plugin_id, permission, action, params, status, requested_at) VALUES (?, ?, ?, 'grant', ?, 'pending', ?)")
            .run(approvalId, id, missing.join(','), params, nowIso()),
        );
        this.logCall(id, tool, 'approval_required', missing.join(','), Date.now() - start, opts.requestId ?? null, null);
        return { ok: false, code: 'APPROVAL_REQUIRED', approvalId, missing };
      }
      this.logCall(id, tool, 'approval_required', missing.join(','), Date.now() - start, opts.requestId ?? null, null);
      return { ok: false, code: 'APPROVAL_REQUIRED', approvalId: pending.id, missing };
    }
    try {
      const result = await this.runHost(row, manifest, tool, input, grants);
      await this.db.write((d) => d.prepare("UPDATE plugins SET status = 'installed', last_error = NULL, last_good_version = version WHERE id = ?").run(id));
      this.logCall(id, tool, 'ok', perms.join(',') || null, Date.now() - start, opts.requestId ?? null, null);
      return { ok: true, result };
    } catch (err) {
      const msg = (err as Error).message;
      await this.db.write((d) => d.prepare("UPDATE plugins SET last_error = ? WHERE id = ?").run(msg.slice(0, 500), id));
      this.logCall(id, tool, 'error', perms.join(',') || null, Date.now() - start, opts.requestId ?? null, msg.slice(0, 500));
      throw new HttpError(502, 'PLUGIN_EXEC_FAILED', `插件执行失败：${msg}`);
    }
  }

  skills() {
    return this.db.read((d) => d.prepare('SELECT * FROM skills ORDER BY installed_at DESC').all() as { id: string; name: string; version: string | null; source: string; target_agent: string | null; manifest: string; installed_at: string; status: string }[]).map((r) => ({
      ...r,
      manifest: parseJson<Record<string, unknown>>(r.manifest, {}),
    }));
  }

  recentCalls(limit = 50) {
    return this.db.read((d) => d.prepare('SELECT * FROM plugin_calls ORDER BY id DESC LIMIT ?').all(limit));
  }
}
