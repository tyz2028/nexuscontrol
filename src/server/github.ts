import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { KeyManager } from './keys.js';
import { HttpError } from './http.js';
import { nowIso, uuid } from './util.js';
import { sha256Hex } from './crypto.js';
import { assertSafeUrl } from './connectors.js';
import { assertWithinRoots } from './agent-runner.js';

interface GhAccountRow {
  id: string;
  login: string;
  name: string | null;
  avatar_url: string | null;
  html_url: string | null;
  credential_id: string | null;
  scopes: string | null;
  source: string;
  api_url: string;
  created_at: string;
  last_check_at: string | null;
}

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitHubService {
  private deliveries: { id: string; event: string; action: string | null; repo: string; sender: string; summary: string; receivedAt: string }[] = [];
  private deviceClientIds = new Map<string, string>();

  constructor(
    private readonly deps: {
      db: Db;
      cfg: AppConfig;
      keys: KeyManager;
      getDek: () => Buffer | undefined;
      getKeyVersion: () => number;
      triggerBot?: (botId: string, prompt: string) => Promise<unknown>;
    },
  ) {}

  // ---------------- 账号连接与 Token 管理 ----------------

  accounts() {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM gh_accounts ORDER BY created_at').all() as GhAccountRow[]).map((r) => this.rowPublic(r));
  }

  private rowPublic(r: GhAccountRow) {
    return { id: r.id, login: r.login, name: r.name, avatarUrl: r.avatar_url, htmlUrl: r.html_url, scopes: r.scopes ? r.scopes.split(',').map((s) => s.trim()).filter(Boolean) : [], source: r.source, apiUrl: r.api_url, createdAt: r.created_at, lastCheckAt: r.last_check_at };
  }

  account(id?: string): GhAccountRow | undefined {
    if (id) return this.deps.db.read((d) => d.prepare('SELECT * FROM gh_accounts WHERE id = ?').get(id) as GhAccountRow | undefined);
    return this.deps.db.read((d) => d.prepare('SELECT * FROM gh_accounts ORDER BY created_at LIMIT 1').get() as GhAccountRow | undefined);
  }

  status() {
    const acc = this.account();
    return { connected: Boolean(acc), account: acc ? this.rowPublic(acc) : null, accounts: this.accounts() };
  }

  async token(accountId?: string): Promise<string | undefined> {
    const acc = this.account(accountId);
    const dek = this.deps.getDek();
    if (acc && acc.credential_id && dek) {
      const t = await this.deps.keys.readCredential(dek, acc.credential_id);
      if (t) return t;
    }
    return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
  }

  private headers(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: 'application/vnd.github+json',
      'user-agent': 'nexuscontrol',
      'x-github-api-version': '2022-11-28',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  private apiBase(acc?: GhAccountRow): string {
    return (acc?.api_url || 'https://api.github.com').replace(/\/+$/, '');
  }

  private normalizeApiUrl(raw?: string): string {
    const base = String(raw || 'https://api.github.com').trim().replace(/\/+$/, '');
    try { assertSafeUrl(base, true); } catch (e) { throw new HttpError(400, 'BAD_API_URL', (e as Error).message); }
    return base;
  }

  async connectPat(input: { token: string; apiUrl?: string }, dek: Buffer, keyVersion: number) {
    const token = String(input.token || '').trim();
    if (!token || token.length < 10) throw new HttpError(400, 'BAD_TOKEN', 'GitHub Token 不能为空且长度至少 10 位');
    const apiUrl = this.normalizeApiUrl(input.apiUrl);
    const res = await fetch(`${apiUrl}/user`, { headers: this.headers(token), signal: AbortSignal.timeout(15_000) }).catch((e) => { throw new HttpError(502, 'GITHUB_UNREACHABLE', `无法连接 GitHub API：${(e as Error).message}`); });
    if (res.status === 401) throw new HttpError(401, 'GITHUB_UNAUTHORIZED', 'GitHub Token 无效或已过期（HTTP 401）');
    if (!res.ok) throw new HttpError(502, 'GITHUB_ERROR', `验证 Token 失败：HTTP ${res.status}`);
    const me = (await res.json()) as { login: string; name?: string; avatar_url?: string; html_url?: string };
    const scopes = (res.headers.get('x-oauth-scopes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const credId = await this.deps.keys.saveCredential(dek, keyVersion, { name: `github:${me.login}`, kind: 'github_token', provider: 'github', secret: token });
    const id = 'gh_' + sha256Hex(`${me.login}@${apiUrl}`).slice(0, 14);
    const now = nowIso();
    await this.deps.db.write((d) =>
      d.prepare(`INSERT INTO gh_accounts (id, login, name, avatar_url, html_url, credential_id, scopes, source, api_url, created_at, last_check_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pat', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET login=excluded.login, name=excluded.name, avatar_url=excluded.avatar_url, html_url=excluded.html_url, credential_id=excluded.credential_id, scopes=excluded.scopes, api_url=excluded.api_url, last_check_at=excluded.last_check_at`)
        .run(id, me.login, me.name || null, me.avatar_url || null, me.html_url || null, credId, scopes.join(','), apiUrl, now, now),
    );
    return { connected: true, account: this.status().account };
  }

  async disconnect(id?: string): Promise<void> {
    if (id) await this.deps.db.write((d) => d.prepare('DELETE FROM gh_accounts WHERE id = ?').run(id));
    else await this.deps.db.write((d) => d.prepare('DELETE FROM gh_accounts').run());
  }

  // ---------------- OAuth Device Flow ----------------

  async startDeviceFlow(input: { clientId?: string; apiUrl?: string }) {
    const clientId = String(input.clientId || this.deps.db.get('github_oauth_client_id') || process.env.NEXUS_GITHUB_CLIENT_ID || '').trim();
    if (!clientId) {
      throw new HttpError(400, 'GITHUB_CLIENT_ID_REQUIRED', '设备码登录需要一个 GitHub OAuth App 的 Client ID：请在 github.com/settings/developers 创建 OAuth App（勾选 Enable Device Flow），或直接在上方粘贴 Personal Access Token（最简单）。');
    }
    const apiUrl = this.normalizeApiUrl(input.apiUrl);
    const hostBase = apiUrl.includes('/api/v3') ? apiUrl.replace(/\/api\/v3.*$/, '') : apiUrl.replace('api.github.com', 'github.com').replace('api/', '');
    const res = await fetch(`${hostBase}/login/device/code`, {
      method: 'POST', headers: { ...this.headers(undefined), 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, scope: 'repo read:org workflow' }), signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json()) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; error_description?: string; error?: string };
    if (!res.ok || !json.device_code) throw new HttpError(502, 'DEVICE_FLOW_FAILED', json.error_description || json.error || `获取设备码失败 HTTP ${res.status}`);
    this.deviceClientIds.set(json.device_code, `${hostBase}|${clientId}`);
    return { deviceCode: json.device_code, userCode: json.user_code, verificationUri: json.verification_uri || 'https://github.com/login/device', expiresIn: json.expires_in || 900, interval: json.interval || 5 };
  }

  async pollDeviceFlow(deviceCode: string) {
    const cached = this.deviceClientIds.get(deviceCode);
    const clientId = (cached ? cached.split('|')[1] : process.env.NEXUS_GITHUB_CLIENT_ID || this.deps.db.get('github_oauth_client_id') || '').trim();
    const hostBase = cached ? cached.split('|')[0] : 'https://github.com';
    if (!clientId) return { status: 'error', error: '缺少 Client ID（请重新发起设备码登录）' };
    const res = await fetch(`${hostBase}/login/oauth/access_token`, {
      method: 'POST', headers: { ...this.headers(undefined), 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
    if (json.access_token) {
      const dek = this.deps.getDek();
      if (!dek) return { status: 'error', error: '密钥库未解锁，请先在浏览器登录控制台后再完成授权' };
      const acc = await this.connectPat({ token: json.access_token, apiUrl: cached ? (hostBase === 'https://github.com' ? 'https://api.github.com' : `${hostBase}/api/v3`) : 'https://api.github.com' }, dek, this.deps.getKeyVersion());
      this.deviceClientIds.delete(deviceCode);
      return { status: 'connected', ...acc };
    }
    if (json.error === 'authorization_pending') return { status: 'pending' };
    if (json.error === 'slow_down') return { status: 'pending', slowDown: true };
    return { status: 'error', error: json.error_description || json.error || '授权未完成' };
  }

  // ---------------- GitHub REST API ----------------

  private async api(method: string, pathOrUrl: string, body?: unknown, query?: Record<string, string | number | boolean | undefined>) {
    const acc = this.account();
    const token = await this.token();
    let url = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.apiBase(acc)}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    if (query) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
      url = u.toString();
    }
    const res = await fetch(url, {
      method, headers: this.headers(token, body !== undefined ? { 'content-type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
    }).catch((e) => { throw new HttpError(502, 'GITHUB_UNREACHABLE', `GitHub API 请求失败：${(e as Error).message}`); });
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.message || text.slice(0, 300) || `HTTP ${res.status}`;
      throw new HttpError(res.status === 401 || res.status === 403 || res.status === 404 ? res.status : 502, 'GITHUB_API_ERROR', `GitHub API：${msg}`);
    }
    return { data, headers: res.headers };
  }

  private needRepo(input: { owner?: string; repo?: string }) {
    const owner = String(input.owner || '').trim();
    const repo = String(input.repo || '').trim().replace(/\.git$/, '');
    if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) throw new HttpError(400, 'BAD_REPO', 'owner 与 repo 参数必填且只能包含字母数字._-');
    return { owner, repo };
  }

  async overview() {
    const [user, rate] = await Promise.all([this.api('GET', '/user'), this.api('GET', '/rate_limit').catch(() => ({ data: {} }))]);
    const rl = (rate.data as any)?.resources?.core || {};
    return { user: user.data, rate: { limit: rl.limit, remaining: rl.remaining, resetAt: rl.reset ? new Date(rl.reset * 1000).toISOString() : null }, account: this.status().account };
  }

  async repos(input: { search?: string; page?: number } = {}) {
    const res = await this.api('GET', '/user/repos', undefined, { per_page: 50, sort: 'updated', page: input.page || 1, affiliation: 'owner,collaborator,organization_member' });
    let list = (Array.isArray(res.data) ? res.data : []) as any[];
    const q = String(input.search || '').trim().toLowerCase();
    if (q) list = list.filter((r) => `${r.full_name} ${r.description || ''}`.toLowerCase().includes(q));
    return list.map((r) => ({ id: r.id, fullName: r.full_name, name: r.name, owner: r.owner?.login, private: Boolean(r.private), description: r.description || '', htmlUrl: r.html_url, cloneUrl: r.clone_url, sshUrl: r.ssh_url, defaultBranch: r.default_branch, stars: r.stargazers_count, language: r.language, updatedAt: r.updated_at, openIssues: r.open_issues_count }));
  }

  async createRepo(input: Record<string, any>) {
    const name = String(input.name || '').trim();
    if (!/^[\w.-]+$/.test(name)) throw new HttpError(400, 'BAD_REPO_NAME', '仓库名非法');
    const res = await this.api('POST', '/user/repos', { name, description: input.description || '', private: Boolean(input.private), auto_init: Boolean(input.autoInit) });
    return { fullName: res.data.full_name, cloneUrl: res.data.clone_url, htmlUrl: res.data.html_url };
  }

  async branches(input: { owner?: string; repo?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('GET', `/repos/${owner}/${repo}/branches`, undefined, { per_page: 50 });
    return (Array.isArray(r.data) ? r.data : []).map((b: any) => ({ name: b.name, sha: b.commit?.sha, protected: b.protected }));
  }

  async issues(input: { owner?: string; repo?: string; state?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('GET', `/repos/${owner}/${repo}/issues`, undefined, { state: input.state || 'open', per_page: 40, sort: 'updated' });
    return (Array.isArray(r.data) ? r.data : []).filter((x: any) => !x.pull_request).map((i: any) => ({ number: i.number, title: i.title, state: i.state, user: i.user?.login, labels: (i.labels || []).map((l: any) => l.name || l), comments: i.comments, body: i.body || '', htmlUrl: i.html_url, createdAt: i.created_at, updatedAt: i.updated_at }));
  }

  async createIssue(input: Record<string, any>) {
    const { owner, repo } = this.needRepo(input);
    const title = String(input.title || '').trim();
    if (!title) throw new HttpError(400, 'BAD_TITLE', 'Issue 标题不能为空');
    const r = await this.api('POST', `/repos/${owner}/${repo}/issues`, { title, body: String(input.body || ''), labels: Array.isArray(input.labels) ? input.labels.map(String) : undefined });
    return { number: r.data.number, htmlUrl: r.data.html_url, title: r.data.title };
  }

  async commentIssue(input: { owner?: string; repo?: string; number?: number; body: string }) {
    const { owner, repo } = this.needRepo(input);
    if (!input.number) throw new HttpError(400, 'BAD_NUMBER', 'Issue 编号必填');
    const r = await this.api('POST', `/repos/${owner}/${repo}/issues/${input.number}/comments`, { body: String(input.body || '') });
    return { id: r.data.id, htmlUrl: r.data.html_url };
  }

  async closeIssue(input: { owner?: string; repo?: string; number?: number }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('PATCH', `/repos/${owner}/${repo}/issues/${input.number}`, { state: 'closed' });
    return { number: r.data.number, state: r.data.state };
  }

  async pulls(input: { owner?: string; repo?: string; state?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('GET', `/repos/${owner}/${repo}/pulls`, undefined, { state: input.state || 'open', per_page: 40, sort: 'updated' });
    return (Array.isArray(r.data) ? r.data : []).map((p: any) => ({ number: p.number, title: p.title, state: p.state, draft: Boolean(p.draft), user: p.user?.login, head: p.head?.ref, base: p.base?.ref, mergeableState: p.mergeable_state, body: p.body || '', htmlUrl: p.html_url, createdAt: p.created_at }));
  }

  async createPull(input: Record<string, any>) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('POST', `/repos/${owner}/${repo}/pulls`, { title: String(input.title || ''), head: String(input.head || ''), base: String(input.base || ''), body: String(input.body || ''), draft: Boolean(input.draft) });
    return { number: r.data.number, htmlUrl: r.data.html_url };
  }

  async mergePull(input: { owner?: string; repo?: string; number?: number; method?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('PUT', `/repos/${owner}/${repo}/pulls/${input.number}/merge`, { merge_method: ['merge', 'squash', 'rebase'].includes(String(input.method)) ? String(input.method) : 'squash' });
    return { merged: Boolean(r.data.merged), sha: r.data.sha, message: r.data.message };
  }

  async workflowRuns(input: { owner?: string; repo?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('GET', `/repos/${owner}/${repo}/actions/runs`, undefined, { per_page: 25 });
    return ((r.data?.workflow_runs || []) as any[]).map((w) => ({ id: w.id, name: w.name, displayTitle: w.display_title, event: w.event, status: w.status, conclusion: w.conclusion, headBranch: w.head_branch, htmlUrl: w.html_url, createdAt: w.created_at, updatedAt: w.updated_at }));
  }

  async rerunWorkflow(input: { owner?: string; repo?: string; runId?: number }) {
    const { owner, repo } = this.needRepo(input);
    await this.api('POST', `/repos/${owner}/${repo}/actions/runs/${input.runId}/rerun`);
    return { ok: true, rerun: true };
  }

  async releases(input: { owner?: string; repo?: string }) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('GET', `/repos/${owner}/${repo}/releases`, undefined, { per_page: 20 });
    return (Array.isArray(r.data) ? r.data : []).map((x: any) => ({ id: x.id, tagName: x.tag_name, name: x.name, draft: Boolean(x.draft), prerelease: Boolean(x.prerelease), htmlUrl: x.html_url, publishedAt: x.published_at, body: (x.body || '').slice(0, 1000) }));
  }

  async createRelease(input: Record<string, any>) {
    const { owner, repo } = this.needRepo(input);
    const r = await this.api('POST', `/repos/${owner}/${repo}/releases`, { tag_name: String(input.tagName || ''), name: String(input.name || input.tagName || ''), body: String(input.body || ''), draft: Boolean(input.draft), prerelease: Boolean(input.prerelease) });
    return { id: r.data.id, tagName: r.data.tag_name, htmlUrl: r.data.html_url };
  }

  // ---------------- 本地 Git / Worktree / 文件 ----------------

  workspaceRoots(): string[] {
    const def = path.join(this.deps.cfg.dataDir, 'workspaces');
    fs.mkdirSync(def, { recursive: true });
    const extra = (process.env.NEXUS_WORKSPACE_ROOTS || this.deps.db.get('workspace_roots') || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
    return [def, ...extra];
  }

  private workspaceBaseDir(input?: string): string {
    const roots = this.workspaceRoots();
    if (!input) return roots[0];
    const abs = path.resolve(input);
    // 若传入相对名，落到默认工作区下
    const target = input.includes(path.sep) || input.startsWith('~') ? abs : path.join(roots[0], input);
    return assertWithinRoots(target, roots);
  }

  private cleanOutput(s: string, token?: string): string {
    let out = s;
    if (token) out = out.split(token).join('***');
    return out;
  }

  async runGit(args: string[], opts: { cwd?: string; timeoutMs?: number; dek?: Buffer; token?: string; authUrl?: string } = {}): Promise<GitRunResult> {
    const token = opts.token !== undefined ? opts.token : await this.token();
    const env: Record<string, string> = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || this.deps.cfg.dataDir,
      GIT_TERMINAL_PROMPT: '0', LANG: 'C.UTF-8', ...opts.dek ? {} : {},
    };
    if (token) {
      // Token 通过 http.extraheader 环境变量注入，绝不出现在 argv 或 remote URL
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
      env.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${token}`;
      if (opts.authUrl) env['GIT_CONFIG_KEY_0'] = `http.${opts.authUrl.replace(/\/+$/, '')}/.extraheader`;
    }
    return await new Promise<GitRunResult>((resolve, reject) => {
      const child = spawn('git', args, { cwd: opts.cwd || this.deps.cfg.dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, opts.timeoutMs || 120_000);
      timer.unref?.();
      child.stdout?.on('data', (d: Buffer) => { if (stdout.length < 2 * 1024 * 1024) stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 2 * 1024 * 1024) stderr += d.toString('utf8'); });
      child.on('error', (e) => { clearTimeout(timer); reject(new HttpError(500, 'GIT_UNAVAILABLE', `无法执行 git：${e.message}（请确认宿主机已安装 git）`)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout: this.cleanOutput(stdout, token), stderr: this.cleanOutput(stderr, token) });
      });
    });
  }

  private async gitChecked(args: string[], cwd?: string, timeoutMs?: number): Promise<string> {
    const r = await this.runGit(args, { cwd, timeoutMs });
    if (r.code !== 0) throw new HttpError(400, 'GIT_FAILED', (r.stderr || r.stdout || 'git 命令执行失败').slice(0, 600));
    return r.stdout.trim();
  }

  async clone(input: { url: string; targetDir?: string; branch?: string }) {
    const url = String(input.url || '').trim();
    if (!url) throw new HttpError(400, 'BAD_URL', '克隆地址不能为空');
    const isLocalPath = url.startsWith('/') || url.startsWith('./') || url.startsWith('file://');
    if (!isLocalPath) {
      try { assertSafeUrl(url, false); } catch (e) { throw new HttpError(400, 'UNSAFE_CLONE_URL', (e as Error).message); }
      if (!url.startsWith('https://')) throw new HttpError(400, 'HTTPS_REQUIRED', '克隆远程仓库请使用 HTTPS 地址');
    } else {
      assertWithinRoots(url.startsWith('file://') ? new URL(url).pathname : url, this.workspaceRoots());
    }
    const targetName = input.targetDir
      ? (input.targetDir.includes(path.sep) || input.targetDir.startsWith('/') ? input.targetDir : path.join(this.workspaceRoots()[0], input.targetDir))
      : path.join(this.workspaceRoots()[0], url.replace(/\.git$/, '').split('/').pop() || `repo-${Date.now().toString(36)}`);
    const dest = assertWithinRoots(targetName, this.workspaceRoots());
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) throw new HttpError(409, 'DIR_NOT_EMPTY', `目标目录非空：${dest}`);
    const args = ['clone', '--depth', '50'];
    if (input.branch) args.push('--branch', input.branch);
    args.push(url, dest);
    const out = await this.gitChecked(args, undefined, 180_000);
    return { dir: dest, output: out };
  }

  async gitStatus(input: { dir: string }) {
    const dir = assertWithinRoots(input.dir, this.workspaceRoots());
    const branch = await this.gitChecked(['branch', '--show-current'], dir).catch(() => '');
    const porcelain = await this.gitChecked(['status', '--porcelain=v1'], dir);
    const branches = await this.gitChecked(['branch', '--format=%(refname:short)'], dir).then((s) => s.split('\n').filter(Boolean)).catch(() => []);
    const log = await this.gitChecked(['log', '-n', '10', '--pretty=format:%h%x09%an%x09%ad%x09%s', '--date=iso'], dir).then((s) => s.split('\n').filter(Boolean).map((l) => { const [hash, author, date, ...msg] = l.split('\t'); return { hash, author, date, message: msg.join(' ') }; })).catch(() => []);
    const changes = porcelain ? porcelain.split('\n').filter(Boolean).map((l) => ({ code: l.slice(0, 2).trim() || 'M', path: l.slice(3).trim() })) : [];
    return { dir, branch, branches, changes, log };
  }

  async gitBranchesAction(input: { dir: string; action?: string; name?: string }) {
    const dir = assertWithinRoots(input.dir, this.workspaceRoots());
    const name = String(input.name || '').trim();
    if (!name || !/^[\w./-]+$/.test(name)) throw new HttpError(400, 'BAD_BRANCH', '分支名非法');
    if (input.action === 'create') await this.gitChecked(['checkout', '-b', name], dir);
    else await this.gitChecked(['checkout', name], dir);
    return this.gitStatus({ dir });
  }

  async gitCommit(input: { dir: string; message: string; authorName?: string; authorEmail?: string }) {
    const dir = assertWithinRoots(input.dir, this.workspaceRoots());
    const message = String(input.message || '').trim();
    if (!message) throw new HttpError(400, 'BAD_MESSAGE', '提交说明不能为空');
    await this.gitChecked(['add', '-A'], dir);
    const name = input.authorName || this.account()?.login || 'nexuscontrol';
    const email = input.authorEmail || `${name}@users.noreply.github.com`;
    const out = await this.gitChecked(['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-m', message], dir);
    return { output: out, status: await this.gitStatus({ dir }) };
  }

  async worktrees(input: { dir: string; action?: string; targetDir?: string; branch?: string }) {
    const dir = assertWithinRoots(input.dir, this.workspaceRoots());
    if (input.action === 'add') {
      if (!input.targetDir) throw new HttpError(400, 'BAD_DIR', 'Worktree 目标目录必填');
      const target = assertWithinRoots(path.resolve(input.targetDir), this.workspaceRoots());
      const args = ['worktree', 'add', target];
      if (input.branch) args.push('-b', input.branch, 'HEAD');
      await this.gitChecked(args, dir);
    } else if (input.action === 'remove') {
      if (!input.targetDir) throw new HttpError(400, 'BAD_DIR', 'Worktree 目录必填');
      await this.gitChecked(['worktree', 'remove', '--force', path.resolve(input.targetDir)], dir);
    }
    const porcelain = await this.gitChecked(['worktree', 'list', '--porcelain'], dir);
    const list: { path: string; head: string; branch: string }[] = [];
    let cur: any = {};
    for (const line of porcelain.split('\n')) {
      if (line.startsWith('worktree ')) { if (cur.path) list.push(cur); cur = { path: line.slice(9), head: '', branch: '' }; }
      else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
      else if (line === '') { if (cur.path) { list.push(cur); cur = {}; } }
    }
    if (cur.path) list.push(cur);
    return list;
  }

  listFiles(input: { dir?: string; sub?: string }) {
    const root = this.workspaceBaseDir(input.dir);
    const target = input.sub ? assertWithinRoots(path.join(root, input.sub), [root]) : root;
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new HttpError(404, 'DIR_NOT_FOUND', '目录不存在');
    const entries = fs.readdirSync(target, { withFileTypes: true }).filter((e) => e.name !== '.git').slice(0, 300).map((e) => {
      const full = path.join(target, e.name);
      const st = fs.statSync(full);
      return { name: e.name, rel: path.relative(root, full), isDir: e.isDirectory(), size: st.size, modifiedAt: st.mtime.toISOString() };
    }).sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return { root, dir: target, rel: input.sub || '', entries, workspaceRoots: this.workspaceRoots() };
  }

  readFile(input: { dir?: string; rel: string }) {
    const root = this.workspaceBaseDir(input.dir);
    const target = assertWithinRoots(path.resolve(root, input.rel || ''), [root]);
    if (target.includes(`${path.sep}.git${path.sep}`)) throw new HttpError(403, 'GIT_INTERNAL_FORBIDDEN', '不允许直接修改 .git 内部文件');
    const st = fs.statSync(target);
    if (st.size > 1024 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', '文件超过 1MB 在线编辑上限');
    return { rel: input.rel, content: fs.readFileSync(target, 'utf8'), size: st.size, modifiedAt: st.mtime.toISOString() };
  }

  writeFile(input: { dir?: string; rel: string; content: string }) {
    const root = this.workspaceBaseDir(input.dir);
    const target = assertWithinRoots(path.resolve(root, input.rel || ''), [root]);
    if (target.includes(`${path.sep}.git${path.sep}`) || path.basename(target) === '.git') throw new HttpError(403, 'GIT_INTERNAL_FORBIDDEN', '不允许直接修改 .git 内部文件');
    const content = String(input.content ?? '');
    if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', '内容超过 1MB 上限');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode: 0o644 });
    return { ok: true, rel: input.rel, size: Buffer.byteLength(content, 'utf8') };
  }

  // ---------------- GitHub Webhook ----------------

  async webhookInfo() {
    if (!this.deps.db.get('github_webhook_secret')) {
      await this.deps.db.set('github_webhook_secret', crypto.randomBytes(20).toString('hex'));
    }
    return {
      secret: this.deps.db.get('github_webhook_secret') || '',
      path: '/webhook/github',
      botId: this.deps.db.get('github_webhook_bot_id') || '',
      deliveries: this.deliveries.slice(0, 30),
    };
  }

  async setWebhookConfig(botId: string): Promise<void> {
    await this.deps.db.set('github_webhook_bot_id', String(botId || ''));
  }

  async handleWebhook(rawBody: Buffer, signature: string, event: string, deliveryId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const secret = this.deps.db.get('github_webhook_secret') || '';
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const valid = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    if (!secret || !valid) return { status: 401, body: { ok: false, error: 'X-Hub-Signature-256 签名校验失败' } };
    let payload: any = {};
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { ok: false, error: 'JSON 解析失败' } }; }
    const action = payload.action ? String(payload.action) : null;
    const summary = payload.issue?.title || payload.pull_request?.title || payload.head_commit?.message || payload.workflow_run?.display_title || '';
    this.deliveries.unshift({
      id: deliveryId || uuid('ghwh'), event, action, repo: payload.repository?.full_name || '', sender: payload.sender?.login || '',
      summary: String(summary).slice(0, 200), receivedAt: nowIso(),
    });
    if (this.deliveries.length > 100) this.deliveries.length = 100;

    const botId = this.deps.db.get('github_webhook_bot_id');
    if (botId && this.deps.triggerBot && ['issues', 'pull_request', 'push', 'workflow_run', 'release'].includes(event)) {
      const interesting = (event === 'issues' && action === 'opened') || (event === 'pull_request' && (action === 'opened' || action === 'synchronize')) || (event === 'workflow_run' && action === 'completed' && payload.workflow_run?.conclusion !== 'success') || event === 'push';
      if (interesting) {
        const prompt = `GitHub Webhook 事件 [${event}${action ? '/' + action : ''}] 仓库 ${payload.repository?.full_name || ''}：${summary}\n请分析该事件并按你的职责处理（只读分析或给出建议动作）。`;
        void this.deps.triggerBot(botId, prompt).catch(() => undefined);
      }
    }
    return { status: 200, body: { ok: true, event, action } };
  }
}
