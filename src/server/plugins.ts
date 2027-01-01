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
import { unzipSync } from 'fflate';
import type { ChildProcess } from 'node:child_process';
import { assertSafeUrl } from './connectors.js';
import { BUILTIN_TOOL_PLUGINS } from './builtin-plugins.js';
import { UIService } from './uiconfig.js';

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
  main?: string;
  permissions?: string[];
  allowedHosts?: string[];
  skills?: PluginSkill[];
  tools?: string[];
  /** Octopus 原始权限声明与主题贡献（原样保留） */
  octopusPermissions?: unknown;
  octopusCategory?: string;
  octopusRiskLevel?: string;
  octopusIcon?: string;
  octopusMarketId?: string;
  icon?: string;
  marketCategory?: string;
  contributes?: Record<string, any>;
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
  private octoCache?: { at: number; base: string; items: OctoCatalogItem[]; error?: string };
  private octoWorkers = new Map<string, { child: ChildProcess; ready?: Promise<OctoWorkerInfo>; pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>; nextId: number }>();

  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
    private readonly ui?: UIService,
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
      kind: row.source === 'octopus-market' ? 'octopus' : row.source === 'builtin-market' ? 'builtin' : 'other',
      category: manifest.octopusCategory || manifest.marketCategory || '其他',
      riskLevel: manifest.octopusRiskLevel || (!manifest.permissions || manifest.permissions.length === 0 ? 'low' : 'medium'),
      hasThemes: Boolean(manifest.contributes?.themes?.length),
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
    const trusted = Boolean(row.signature) || row.source === 'builtin-market' || row.source === 'octopus-market' || this.mode() === 'developer';
    if (!enabled) this.stopOctoWorker(id);
    await this.db.write((d) => d.prepare('UPDATE plugins SET enabled = ?, status = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, enabled ? (trusted ? 'installed' : 'unsigned') : 'disabled', nowIso(), id));
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', `插件 ${id} 不存在`);
    this.stopOctoWorker(id);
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
    if (row.source === 'octopus-market') {
      return this.callOcto(row, tool, input).then(
        (result) => ({ ok: true as const, result }),
        (err) => { throw err instanceof HttpError ? err : new HttpError(502, 'OCTO_PLUGIN_FAILED', (err as Error).message); },
      );
    }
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

  // ---------------- 双市场：精选原生工具 + Octopus 官方市场 ----------------

  builtinMarket() {
    return BUILTIN_TOOL_PLUGINS.map(({ code: _code, ...rest }) => {
      const inst = this.get(rest.id);
      return { ...rest, source: 'builtin', installed: Boolean(inst), enabled: inst?.enabled ?? false, installedVersion: inst?.version ?? null };
    });
  }

  async installBuiltinPlugin(id: string) {
    const spec = BUILTIN_TOOL_PLUGINS.find((b) => b.id === id);
    if (!spec) throw new HttpError(404, 'BUILTIN_PLUGIN_NOT_FOUND', `原生工具市场中不存在插件 ${id}`);
    const tmp = path.join(this.pluginRoot(), `.tmp-builtin-${uuid()}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const manifest: PluginManifest = {
        id: spec.id, name: spec.name, version: spec.version, description: spec.description,
        permissions: [], entry: 'index.js', tools: spec.tools.map((t) => t.name), icon: spec.icon, marketCategory: spec.category,
      };
      fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
      fs.writeFileSync(path.join(tmp, 'index.js'), spec.code, 'utf8');
      await this.installFromDir(tmp, { source: 'builtin-market', allowUnsigned: true, expectId: id, moveFrom: tmp });
      await this.db.write((d) => d.prepare("UPDATE plugins SET status = 'installed', enabled = 1, updated_at = ? WHERE id = ?").run(nowIso(), id));
      return this.get(id);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private octoMarketBase(): string {
    return (this.db.get('octo_market_url') || process.env.NEXUS_OCTO_MARKET_URL || 'https://octoterm.si').replace(/\/+$/, '');
  }

  private octoTrustCustom(): boolean {
    return this.db.get('octo_market_trust') === '1' || process.env.NEXUS_OCTO_MARKET_TRUST === '1';
  }

  private assertMarketUrl(raw: string): URL {
    const trust = this.octoTrustCustom();
    const u = assertSafeUrl(raw, trust);
    if (u.protocol !== 'https:' && !trust) {
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
      if (!local) throw new HttpError(400, 'MARKET_HTTPS_REQUIRED', '公开市场请求必须使用 HTTPS');
    }
    return u;
  }

  async fetchOctoCatalog(opts: { q?: string; category?: string; refresh?: boolean } = {}) {
    const base = this.octoMarketBase();
    let all: OctoCatalogItem[] = [];
    let error: string | undefined;
    if (!opts.refresh && this.octoCache && this.octoCache.base === base && Date.now() - this.octoCache.at < 60_000) {
      all = this.octoCache.items;
    } else {
      try {
        this.assertMarketUrl(`${base}/v1/plugins/catalog?pageSize=50`);
        const res = await fetch(`${base}/v1/plugins/catalog?pageSize=50`, { headers: { accept: 'application/json', 'user-agent': 'nexuscontrol-market' }, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { items?: any[] };
        if (!Array.isArray(data.items)) throw new Error('目录响应缺少 items 数组');
        all = data.items.map((it) => {
          const p = it.plugin || {};
          const l = it.latest || {};
          const id = String(p.id || '');
          const ver = String(l.version || p.latestVersion || '1.0.0');
          return {
            id,
            name: String(p.name || id),
            nameZh: String(p.localizedNameZh || ''),
            description: String(p.description || ''),
            descriptionZh: String(p.localizedDescriptionZh || ''),
            category: String(p.category || 'other'),
            tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
            icon: String(p.icon || ''),
            downloads: Number(p.downloads) || 0,
            publisher: String(p.publisherName || p.publisherSlug || 'Octopus'),
            featured: Boolean(p.featured),
            version: ver,
            permissions: Array.isArray(l.permissions) ? l.permissions.map(String) : [],
            riskLevel: String(l.riskLevel || 'low'),
            packageSize: Number(l.packageSize) || 0,
            sha256: String(l.sha256 || '').toLowerCase(),
            downloadUrl: String(l.downloadUrl || `${base}/plugins/download/${id}/${ver}.octoplugin`),
          };
        }).filter((x) => x.id);
        this.octoCache = { at: Date.now(), base, items: all };
      } catch (err) {
        error = `Octopus 官方市场连接失败：${(err as Error).message}（原生工具市场仍可离线一键安装）`;
        if (this.octoCache && this.octoCache.base === base) all = this.octoCache.items;
      }
    }
    const q = String(opts.q || '').trim().toLowerCase();
    const filtered = all.filter((x) => {
      if (opts.category && opts.category !== 'all' && x.category !== opts.category) return false;
      if (!q) return true;
      return `${x.id} ${x.name} ${x.nameZh} ${x.description} ${x.descriptionZh} ${x.tags.join(' ')}`.toLowerCase().includes(q);
    });
    const categories = [...new Set(all.map((x) => x.category))];
    return { items: filtered, total: filtered.length, totalUpstream: all.length, categories, error, marketUrl: base, source: 'octopus' };
  }

  async installOctoPlugin(id: string) {
    const cat = await this.fetchOctoCatalog({ refresh: true });
    const entry = cat.items.find((x) => x.id === id);
    if (!entry) throw new HttpError(404, 'OCTO_PLUGIN_NOT_FOUND', cat.error || `Octopus 官方市场中未找到插件 ${id}`);
    if (!/^[0-9a-f]{64}$/i.test(entry.sha256)) throw new HttpError(400, 'BAD_CATALOG_SHA256', '市场索引中的 SHA-256 非法（必须为 64 位十六进制）');
    if (entry.packageSize > 16 * 1024 * 1024) throw new HttpError(413, 'PACKAGE_TOO_LARGE', '插件包超过 16MB 上限');

    const base = new URL(this.octoMarketBase());
    const dl = this.assertMarketUrl(entry.downloadUrl);
    if (dl.origin !== base.origin && !this.octoTrustCustom()) {
      throw new HttpError(400, 'UNTRUSTED_DOWNLOAD_HOST', `下载地址主机 ${dl.origin} 与市场域名 ${base.origin} 不一致`);
    }
    let buf: Buffer;
    try {
      const res = await fetch(dl, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const arr = new Uint8Array(await res.arrayBuffer());
      if (arr.byteLength > 16 * 1024 * 1024) throw new Error('下载包体积超过 16MB 上限');
      buf = Buffer.from(arr);
    } catch (err) {
      throw new HttpError(502, 'OCTO_DOWNLOAD_FAILED', `下载 .octoplugin 失败：${(err as Error).message}`);
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== entry.sha256.toLowerCase()) throw new HttpError(400, 'CHECKSUM_MISMATCH', `SHA-256 校验失败：期望 ${entry.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…`);

    const tmp = path.join(this.pluginRoot(), `.tmp-octo-${uuid()}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const entries = unzipSync(new Uint8Array(buf));
      let total = 0;
      let count = 0;
      for (const [name, data] of Object.entries(entries)) {
        if (name.endsWith('/')) continue;
        if (++count > 2000) throw new HttpError(400, 'ZIP_TOO_MANY', '压缩包文件数量过多');
        const dest = path.resolve(tmp, name);
        if (!dest.startsWith(tmp + path.sep)) throw new HttpError(400, 'ZIP_SLIP', `压缩包含越界路径：${name}`);
        total += data.length;
        if (total > 64 * 1024 * 1024) throw new HttpError(413, 'ZIP_TOO_LARGE', '解压后总体积超过 64MB 上限');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
      }
      let pkgDir = tmp;
      if (!fs.existsSync(path.join(pkgDir, 'plugin.json'))) {
        const subs = fs.readdirSync(tmp).filter((f) => fs.statSync(path.join(tmp, f)).isDirectory());
        const found = subs.find((s) => fs.existsSync(path.join(tmp, s, 'plugin.json')));
        if (found) pkgDir = path.join(tmp, found);
      }
      const mfPath = path.join(pkgDir, 'plugin.json');
      if (!fs.existsSync(mfPath)) throw new HttpError(400, 'MANIFEST_MISSING', '.octoplugin 包内缺少 plugin.json');
      const raw = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Record<string, any>;
      if (String(raw.id) !== id) throw new HttpError(400, 'MANIFEST_MISMATCH', `包内 id (${raw.id}) 与索引 (${id}) 不一致`);
      const enriched = {
        ...raw,
        entry: String(raw.main || raw.entry || 'main.js'),
        main: raw.main ? String(raw.main) : undefined,
        permissions: [],
        octopusPermissions: raw.permissions ?? entry.permissions,
        octopusCategory: entry.category,
        octopusRiskLevel: entry.riskLevel,
        octopusIcon: entry.icon,
        octopusMarketId: id,
        author: raw.publisher || entry.publisher,
      };
      fs.writeFileSync(mfPath, JSON.stringify(enriched, null, 2), 'utf8');
      await this.installFromDir(pkgDir, { source: 'octopus-market', allowUnsigned: true, expectId: id, moveFrom: pkgDir });
      await this.db.write((d) => d.prepare("UPDATE plugins SET status = 'installed', enabled = 1, updated_at = ? WHERE id = ?").run(nowIso(), id));
      return this.get(id);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'OCTO_INSTALL_FAILED', (err as Error).message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async installMarketPlugin(id: string) {
    if (BUILTIN_TOOL_PLUGINS.some((b) => b.id === id)) return this.installBuiltinPlugin(id);
    return this.installOctoPlugin(id);
  }

  // ---------------- Octopus 主题导入与应用 ----------------

  private sanitizeColor(v: unknown, fallback: string): string {
    const s = String(v || '').trim();
    return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s) || /^rgba?\([\d.,\s]+\)$/.test(s) ? s : fallback;
  }

  listThemes(pluginId: string) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', '插件不存在');
    const manifest = parseJson<PluginManifest>(row.manifest, { id: row.id, name: row.name, version: row.version });
    const themes = manifest.contributes?.themes;
    if (!Array.isArray(themes) || !row.package_dir) return [];
    const dir = row.package_dir;
    const out: any[] = [];
    for (const t of themes.slice(0, 30)) {
      if (!t || !t.path) continue;
      const rel = path.resolve(dir, String(t.path));
      if (!rel.startsWith(dir + path.sep) || !fs.existsSync(rel)) continue;
      try {
        const json = JSON.parse(fs.readFileSync(rel, 'utf8')) as Record<string, any>;
        const key = String(t.id || t.path);
        const nexusThemeId = 'octo-' + sha256Hex(`${pluginId}:${key}`).slice(0, 10);
        const c = json.colors || {};
        const bg = this.sanitizeColor(c.Background, '#f7f9fc');
        const surface = this.sanitizeColor(c.SurfaceRaised || c.Surface, '#ffffff');
        const surface2 = this.sanitizeColor(c.SurfaceMuted || c.Surface, '#eef4fc');
        const border = this.sanitizeColor(c.Border, '#dde5f2');
        const accent = this.sanitizeColor(c.Accent || json.accent, '#2679d8');
        const accent2 = this.sanitizeColor(c.AccentStrong, accent);
        const text = this.sanitizeColor(c.Foreground, '#16243a');
        const muted = this.sanitizeColor(c.TextMuted || c.TextSecondary, '#5b6d87');
        const ok = this.sanitizeColor(c.Success, '#10b981');
        const warn = this.sanitizeColor(c.Warning, '#f59e0b');
        const err = this.sanitizeColor(c.Danger, '#ef4444');
        const corners = Number(json.corners);
        const radius = Number.isFinite(corners) ? Math.max(2, Math.min(24, Math.round(corners * 12))) : 10;
        const fontRaw = String(json.fonts?.ui || '').replace(/[;{}<>]/g, '').slice(0, 200);
        const label = String(t.localized?.['zh-CN']?.label || t.label || t.name || json.name || key).slice(0, 120);
        const css = `html[data-theme="${nexusThemeId}"] {\n  --bg: ${bg};\n  --surface: ${surface};\n  --surface-2: ${surface2};\n  --border: ${border};\n  --accent: ${accent};\n  --accent-2: ${accent2};\n  --text: ${text};\n  --muted: ${muted};\n  --ok: ${ok};\n  --warn: ${warn};\n  --err: ${err};\n  --radius: ${radius}px;${fontRaw ? `\n  --font-family: ${fontRaw};` : ''}\n}\n`;
        out.push({ key, nexusThemeId, label, appearance: String(t.appearance || json.appearance || 'dark'), accent, swatch: { bg, surface, accent, text }, css, previewColors: c });
      } catch { /* 跳过坏主题文件 */ }
    }
    return out;
  }

  async applyThemeFromPlugin(pluginId: string, themeKey: string, applyNow = true) {
    if (!this.ui) throw new HttpError(500, 'UI_SERVICE_UNAVAILABLE', '主题服务未挂载');
    const list = this.listThemes(pluginId);
    const t = list.find((x) => x.key === themeKey || x.nexusThemeId === themeKey);
    if (!t) throw new HttpError(404, 'THEME_NOT_FOUND', '该插件中未找到指定主题');
    await this.ui.putTheme({ id: t.nexusThemeId, label: t.label, description: `来自 Octopus 主题插件 ${pluginId}`, css: t.css });
    if (applyNow) await this.ui.updateConfig({ theme: t.nexusThemeId });
    return { themeId: t.nexusThemeId, label: t.label, applied: applyNow };
  }

  // ---------------- Octopus Jaunt 桥：插件沙箱工作进程 ----------------

  private stopOctoWorker(id: string): void {
    const w = this.octoWorkers.get(id);
    if (!w) return;
    this.octoWorkers.delete(id);
    try { w.child.stdin?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch { /* ignore */ }
    for (const p of w.pending.values()) p.reject(new Error('插件进程已关闭'));
    w.pending.clear();
    const timer = setTimeout(() => { try { w.child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
    timer.unref?.();
    w.child.on('exit', () => clearTimeout(timer));
  }

  close(): void {
    for (const id of [...this.octoWorkers.keys()]) this.stopOctoWorker(id);
  }

  private async ensureOctoWorker(row: PluginRow, manifest: PluginManifest): Promise<{ info: OctoWorkerInfo; invoke: (kind: string, name: string, args: any, text?: string) => Promise<any> }> {
    const existing = this.octoWorkers.get(row.id);
    if (existing && existing.child.exitCode === null && !existing.child.killed && existing.ready) {
      const ready = await existing.ready;
      const invoke = (kind: string, name: string, args: any, text = '') => this.sendOctoInvoke(existing, kind, name, args, text);
      return { info: ready, invoke };
    }
    const dir = row.package_dir || path.join(this.pluginRoot(), row.id);
    const entry = manifest.entry || manifest.main || 'main.js';
    const hostPath = path.join(__dirname, 'octo-plugin-host.mjs');
    const sdkCandidates = [path.join(__dirname, 'vendor', 'octopus-sdk.js'), path.resolve(process.cwd(), 'src/server/vendor/octopus-sdk.js')];
    const sdkPath = sdkCandidates.find((p) => fs.existsSync(p)) || sdkCandidates[0];
    const dataPath = path.join(this.cfg.dataDir, 'plugin-data', row.id);
    const permObj = manifest.octopusPermissions as any;
    const allowedCommands: string[] = permObj && typeof permObj === 'object' && !Array.isArray(permObj) && permObj.process?.run ? permObj.process.run.map(String) : [];

    const child = spawn(process.execPath, ['--experimental-vm-modules', '--no-warnings', hostPath], {
      cwd: dir, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rec = { child, pending: new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>(), nextId: 100, ready: undefined as Promise<OctoWorkerInfo> | undefined };
    let buf = '';
    let lastStderr = '';
    let readyResolve!: (v: OctoWorkerInfo) => void;
    let readyReject!: (e: Error) => void;
    rec.ready = new Promise<OctoWorkerInfo>((res, rej) => { readyResolve = res; readyReject = rej; });
    const initTimer = setTimeout(() => readyReject(new Error(`Octopus 插件初始化超时：${lastStderr.slice(-200)}`)), 25_000);
    initTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { type: string; id?: number; ok?: boolean; error?: string; result?: unknown };
          if (msg.type === 'ready') {
            clearTimeout(initTimer);
            if (msg.ok) readyResolve(msg as unknown as OctoWorkerInfo);
            else readyReject(new Error(msg.error || '插件 activate 失败'));
          } else if (msg.type === 'result' && msg.id !== undefined) {
            const p = rec.pending.get(Number(msg.id));
            if (p) { rec.pending.delete(Number(msg.id)); if (msg.ok) p.resolve(msg.result ?? null); else p.reject(new Error(msg.error || '插件执行失败')); }
          }
        } catch { /* 非 JSON 行忽略 */ }
      }
    });
    child.stderr?.on('data', (d: Buffer) => { lastStderr = (lastStderr + d.toString('utf8')).slice(-3000); });
    child.on('exit', (code) => {
      clearTimeout(initTimer);
      const err = new Error(`Octopus 插件宿主退出（code=${code}）：${lastStderr.slice(-300)}`);
      readyReject(err);
      for (const p of rec.pending.values()) p.reject(err);
      rec.pending.clear();
      if (this.octoWorkers.get(row.id)?.child === child) this.octoWorkers.delete(row.id);
    });
    this.octoWorkers.set(row.id, rec);
    child.stdin?.write(JSON.stringify({
      type: 'init', id: 1, dir, entry, manifest, sdkPath, dataPath,
      workspaceRoots: [this.cfg.dataDir], allowedCommands,
    }) + '\n');

    const ready = await rec.ready;
    const invoke = (kind: string, name: string, args: any, text = '') => this.sendOctoInvoke(rec, kind, name, args, text);
    return { info: ready, invoke };
  }

  private sendOctoInvoke(rec: { child: ChildProcess; pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>; nextId: number }, kind: string, name: string, args: any, text = ''): Promise<any> {
    const id = rec.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { rec.pending.delete(id); reject(new Error('插件工具响应超时')); }, 30_000);
      timer.unref?.();
      rec.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { rec.child.stdin?.write(JSON.stringify({ type: 'invoke', id, kind, name, args, text }) + '\n'); } catch (e) { clearTimeout(timer); rec.pending.delete(id); reject(e as Error); }
    });
  }

  async octoCapabilities(pluginId: string) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as PluginRow | undefined);
    if (!row) throw new HttpError(404, 'PLUGIN_NOT_FOUND', '插件不存在');
    const manifest = parseJson<PluginManifest>(row.manifest, { id: row.id, name: row.name, version: row.version });
    const themes = this.listThemes(pluginId).map(({ css: _css, previewColors: _pc, ...t }) => t);
    if (row.source !== 'octopus-market') {
      return { themes, tools: (manifest.tools || []).map((name) => ({ id: name, name, kind: 'builtin', description: '原生工具函数' })), commands: [], exports: [] };
    }
    const dir = row.package_dir || path.join(this.pluginRoot(), row.id);
    const entryPath = path.join(dir, manifest.entry || manifest.main || 'main.js');
    let worker: Partial<OctoWorkerInfo> = {};
    if (fs.existsSync(entryPath) && row.enabled) {
      try {
        const w = await this.ensureOctoWorker(row, manifest);
        worker = w.info;
      } catch (err) {
        return { themes, tools: [], commands: [], exports: [], error: (err as Error).message };
      }
    }
    return { themes, tools: worker.tools || [], commands: worker.commands || [], exports: worker.exports || [] };
  }

  private async callOcto(row: PluginRow, tool: string, input: unknown): Promise<unknown> {
    const manifest = parseJson<PluginManifest>(row.manifest, { id: row.id, name: row.name, version: row.version });
    const w = await this.ensureOctoWorker(row, manifest);
    let kind = 'mcp';
    let name = tool || '';
    if (name.startsWith('command:')) { kind = 'command'; name = name.slice(8); }
    else if (name.startsWith('export:')) { kind = 'export'; name = name.slice(7); }
    else if (name.startsWith('mcp:')) { name = name.slice(4); }
    else if (tool === '' || tool === 'default' || !tool) {
      const firstMcp = (w.info.tools || [])[0];
      if (firstMcp) name = firstMcp.id;
      else if ((w.info.commands || [])[0]) { kind = 'command'; name = w.info.commands[0].id; }
      else throw new HttpError(400, 'NO_PLUGIN_TOOLS', '该插件未注册可调用的 MCP 工具或命令（纯主题/面板插件可在「主题」区直接一键应用）');
    }
    try {
      const result = await w.invoke(kind, name, input ?? {});
      this.db.write((d) => d.prepare("UPDATE plugins SET last_error = NULL, status = 'installed' WHERE id = ?").run(row.id));
      this.logCall(row.id, tool || name, 'ok', null, 0, null, null);
      return result;
    } catch (err) {
      this.db.write((d) => d.prepare('UPDATE plugins SET last_error = ? WHERE id = ?').run((err as Error).message.slice(0, 500), row.id));
      throw err;
    }
  }

  builtinSpecs() {
    return BUILTIN_TOOL_PLUGINS;
  }

}

interface OctoCatalogItem {
  id: string; name: string; nameZh: string; description: string; descriptionZh: string;
  category: string; tags: string[]; icon: string; downloads: number; publisher: string; featured: boolean;
  version: string; permissions: string[]; riskLevel: string; packageSize: number; sha256: string; downloadUrl: string;
}

interface OctoWorkerInfo {
  tools: { id: string; kind: string; name: string; description?: string; inputSchema?: unknown; target?: string }[];
  commands: { id: string; kind: string; name: string }[];
  exports: string[];
  logs?: string[];
}
