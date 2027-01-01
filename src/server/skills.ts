import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { unzipSync } from 'fflate';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';
import { nowIso } from './util.js';
import { sha256Hex } from './crypto.js';
import { assertSafeUrl } from './connectors.js';
import { extractTarGz } from './sign.js';
import { assertWithinRoots } from './agent-runner.js';

export interface SkillEntry {
  slug: string;
  name: string;
  description: string;
  version: string;
  source: string;
  scope: 'user' | 'project';
  projectRoot: string;
  dirPath: string;
  body: string;
  syncedTargets: string[];
  isThirdParty: boolean;
  updatedAt: string;
}

export interface SkillTargetSpec {
  id: string;
  label: string;
  clients: string;
  globalRel: string;
  projectRel: string;
  defaultSelected: boolean;
}

/** 与 Octopus PluginSkillInstaller 对齐并扩展 CodeBuddy / ZCode */
export const SKILL_TARGETS: SkillTargetSpec[] = [
  { id: 'agents', label: '通用 .agents 标准', clients: 'OpenCode / Amp / Cline / Qwen / Kimi 等 30+ 智能体', globalRel: '.agents/skills', projectRel: '.agents/skills', defaultSelected: true },
  { id: 'claude', label: 'Claude Code', clients: 'Claude Code CLI / ACP', globalRel: '.claude/skills', projectRel: '.claude/skills', defaultSelected: true },
  { id: 'codex', label: 'Codex CLI', clients: 'OpenAI Codex CLI', globalRel: '.codex/skills', projectRel: '.codex/skills', defaultSelected: true },
  { id: 'codebuddy', label: 'CodeBuddy', clients: 'CodeBuddy Code（兼容 Claude Skills）', globalRel: '.codebuddy/skills', projectRel: '.codebuddy/skills', defaultSelected: true },
  { id: 'cursor', label: 'Cursor', clients: 'Cursor Agent', globalRel: '.cursor/skills', projectRel: '.cursor/skills', defaultSelected: false },
  { id: 'gemini', label: 'Gemini CLI', clients: 'Gemini CLI', globalRel: '.gemini/skills', projectRel: '.gemini/skills', defaultSelected: false },
  { id: 'zcode', label: 'ZCode', clients: 'Z.ai ZCode CLI', globalRel: '.zcode/skills', projectRel: '.zcode/skills', defaultSelected: false },
  { id: 'copilot', label: 'GitHub Copilot', clients: 'GitHub Copilot CLI / VS Code', globalRel: '.copilot/skills', projectRel: '.github/skills', defaultSelected: false },
];

export interface SkillTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  body: string;
}

export const BUILTIN_SKILLS: SkillTemplate[] = [
  { id: 'code-review', name: '代码审查与风险分级', description: '按严重度分级找出缺陷、并发与安全风险，给出可执行修复建议', category: '研发', body: '你是资深代码审查专家。审查代码时：\n1. 先理解改动意图与调用链，不要只看单行 diff。\n2. 按严重度分级输出：`[阻断] / [高] / [中] / [低]`，每条注明文件路径、行号、触发条件与后果。\n3. 重点检查：空指针/边界条件、并发竞态与事务一致性、注入与越权、密钥泄露、资源未释放、错误吞没。\n4. 每条问题给出最小修改建议或代码片段；没有问题的方面明确说“未发现明显问题”，不要凑数。\n5. 结尾给出是否建议合并的结论。' },
  { id: 'security-audit', name: '安全审计与 SSRF/注入排查', description: '面向 Web/Agent 系统的认证、注入、SSRF、密钥与沙箱安全检查清单', category: '安全', body: '执行安全审计时遵循以下清单：\n- 认证与会话：Cookie HttpOnly/SameSite、令牌过期与撤销、默认口令是否强制修改。\n- 输入与执行：SQL 参数化、命令拼接禁止未转义输入、路径穿越（../）与符号链接越界。\n- SSRF：外发 URL 协议白名单、拒绝内网/回环/169.254 元数据地址（除非显式配置可信内网）。\n- 密钥管理：密钥不落明文日志、不落 Git 配置 URL、落盘权限 0600、最小环境变量传递。\n- 插件/子进程：最小权限、超时回收、输出大小上限。' },
  { id: 'conventional-commit', name: 'Conventional Commit 提交规范', description: '生成符合 Conventional Commits 的中文或英文提交信息与变更说明', category: 'Git', body: '根据 git diff 和 git status 生成提交信息：\n- 格式：`<type>(<scope>): <subject>`，type 取 feat/fix/refactor/perf/test/docs/chore/build/ci。\n- subject 不超过 72 字符，祈使句，不加句号。\n- body 用要点列出关键改动、兼容性影响与测试情况；如有破坏性变更写 `BREAKING CHANGE:`。\n- 不要编造 diff 中不存在的功能。' },
  { id: 'pr-description', name: '高质量 Pull Request 描述', description: '生成背景、方案、测试证据与风险回滚的 PR 模板', category: 'Git', body: '撰写 PR 描述时包含四个部分：\n## 变更目的（解决什么问题、关联 issue）\n## 实现方案（核心设计、关键取舍、主要文件改动）\n## 测试与验证（单测/E2E/手工验证命令与结果）\n## 风险与回滚（兼容性、配置/数据库变更、回滚步骤）\n语言简洁准确，不使用夸张形容词。' },
  { id: 'unit-test-writer', name: '边界单元测试设计', description: '针对被测函数设计正常、边界、异常与并发测试用例', category: '测试', body: '编写单元测试时：\n1. 先列出函数前置条件、返回值契约和副作用。\n2. 覆盖：典型输入、空值/零值/极大值边界、非法输入、外部依赖超时/失败、重复调用幂等性。\n3. 测试之间无共享可变状态，外部 IO 用临时目录或 mock 隔离。\n4. 断言具体行为与错误类型，不只断言“未抛错”。' },
  { id: 'debug-root-cause', name: '故障定位与根因分析', description: '从报错栈与日志反推根因，避免头痛医头的无效补丁', category: '排错', body: '排查故障时按证据链推进：\n1. 原样引用关键报错、堆栈帧与首次出现时间。\n2. 给出最可能的 2~3 个假设及每个假设的验证方法（最小复现步骤或日志点）。\n3. 先用最小实验排除假设，再改代码。\n4. 修复后补一个能复现该缺陷的回归测试，并说明为什么之前的测试没拦住。' },
  { id: 'refactor-safe', name: '小步安全重构', description: '行为保持不变前提下分步重构并明确验证点', category: '研发', body: '执行重构遵循：\n- 不改变外部可观察行为，不混入新功能。\n- 每步只做一种结构调整（提取函数、消除重复、收窄接口、替换依赖），保持可编译。\n- 先跑现有测试确认基线，改完再跑并对比差异。\n- 总结改动点与验证结果。' },
  { id: 'ts-strict', name: 'TypeScript 严格类型规范', description: '消除 any、收窄未知错误、处理异步取消与超时', category: '研发', body: 'TypeScript 编码规范：\n- 禁用隐式/显式 any，外部 JSON 一律先以 unknown 接收再校验结构。\n- catch (err) 使用 `(err as Error).message` 前先判空。\n- 外部 fetch/spawn 必须设置超时（AbortSignal.timeout）并处理非 2xx 响应。\n- 可空值优先用显式判断而非非空断言 `!`，除非已保证初始化。' },
  { id: 'sql-sqlite', name: 'SQLite 事务与查询优化', description: 'WAL、参数绑定、事务原子性与索引检查', category: '数据库', body: 'SQLite 优化与排错要点：\n- 所有写操作使用参数绑定（?），禁止字符串拼接 SQL。\n- 多步写入放进事务；高并发开启 WAL 与 busy_timeout。\n- 用 EXPLAIN QUERY PLAN 检查全表扫描，为高频过滤列加索引。\n- 大结果集使用 LIMIT 分页，避免一次性读入内存。' },
  { id: 'docker-hardening', name: 'Docker 镜像瘦身与加固', description: '多阶段构建、非 root 运行、健康检查与卷持久化', category: '运维', body: 'Docker 部署检查项：\n- 使用多阶段构建，运行时只复制 dist 与生产依赖。\n- 非 root 用户运行（USER node 或专用 uid），数据目录提前 chown。\n- 配置 HEALTHCHECK 探针，挂载 /data 持久卷。\n- 容器内监听 0.0.0.0，但默认凭据需提示修改或通过环境变量预置强密码。' },
  { id: 'bot-handoff', name: 'Bot 任务拆解与 /handoff 协作', description: '让 Bot 把复杂任务拆解并委派给其他专业 Bot', category: '协作', body: '你是多 Bot 团队中的协调者。当任务需要其他专业成员完成时：\n1. 先拆成互不重叠的小任务，说明验收标准。\n2. 需要交接时在回复中单独一行写：`/handoff @成员名 具体任务描述`。\n3. 成员名必须来自团队成员列表，不要发明不存在的成员。\n4. 收到成员回传结果后做汇总与交叉复核，向用户输出最终结论。' },
  { id: 'octopus-plugin-dev', name: 'Octopus 插件开发指南', description: '编写符合 Octopus manifest + octopus.js SDK 规范的插件', category: '插件', body: 'Octopus 插件规范要点：\n- plugin.json 声明 schema:1、id（小写点分）、name、version、main、engines.api、permissions（最小权限）与 contributes（views/panels/commands/mcpTools/themes）。\n- 入口 main.js 使用 ESM `import { commands, mcp } from "octopus"`，导出 `export async function activate(ctx)` 与可选 `deactivate()`。\n- 持久化用 `ctx.globalState.get/set` 或 `ctx.projectState(id)`。\n- MCP 工具通过 `mcp.registerTool(id, { description, inputSchema, async execute(args) { return { content: [{ type: "text", text }] }; } })` 注册。' },
];

function slugify(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return base.length >= 2 ? base : `skill-${crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
}

export function parseSkillMd(text: string): { name?: string; description?: string; version?: string; source?: string; body: string } {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/.exec(text.replace(/^﻿/, ''));
  if (!m) return { body: text };
  try {
    const meta = YAML.parse(m[1]) || {};
    return { name: meta.name ? String(meta.name) : undefined, description: meta.description ? String(meta.description) : undefined, version: meta.version ? String(meta.version) : undefined, source: meta.source ? String(meta.source) : undefined, body: m[2].trim() };
  } catch {
    return { body: m[2].trim() };
  }
}

function serializeSkillMd(meta: { name: string; description: string; version: string; source: string }, body: string): string {
  const front = YAML.stringify({ name: meta.name, description: meta.description, version: meta.version, source: meta.source }, { lineWidth: 0 }).trimEnd();
  return `---\n${front}\n---\n\n${body.trim()}\n`;
}

export class SkillService {
  constructor(private readonly db: Db, private readonly cfg: AppConfig) {}

  rootDir(): string {
    const d = path.join(this.cfg.dataDir, 'skills');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  private rowToEntry(r: any): SkillEntry {
    let body = r.body as string;
    try { const f = path.join(r.dir_path, 'SKILL.md'); if (fs.existsSync(f)) body = parseSkillMd(fs.readFileSync(f, 'utf8')).body; } catch { /* ignore */ }
    return {
      slug: r.slug, name: r.name, description: r.description, version: r.version, source: r.source,
      scope: r.scope, projectRoot: r.project_root || '', dirPath: r.dir_path, body,
      syncedTargets: JSON.parse(r.synced_targets || '[]'), isThirdParty: Boolean(r.is_third_party), updatedAt: r.updated_at,
    };
  }

  list(): SkillEntry[] {
    return (this.db.read((d) => d.prepare('SELECT * FROM skill_library ORDER BY updated_at DESC').all() as any[])).map((r) => this.rowToEntry(r));
  }

  get(slug: string, scope = 'user', projectRoot = ''): SkillEntry | undefined {
    const r = this.db.read((d) => d.prepare('SELECT * FROM skill_library WHERE slug = ? AND scope = ? AND project_root = ?').get(slug, scope, projectRoot) as any);
    return r ? this.rowToEntry(r) : undefined;
  }

  /** 从磁盘目录读取最新正文（用户手工改过 SKILL.md 时也能生效） */
  readBody(entry: SkillEntry): string {
    try {
      const f = path.join(entry.dirPath, 'SKILL.md');
      if (fs.existsSync(f)) return parseSkillMd(fs.readFileSync(f, 'utf8')).body || entry.body;
    } catch { /* fallback */ }
    return entry.body;
  }

  builtinCatalog() {
    return BUILTIN_SKILLS.map((s) => ({ ...s, installed: Boolean(this.get(slugify(s.name)) || this.get(slugify(s.id))) }));
  }

  async seedBuiltin(id: string): Promise<SkillEntry> {
    const tpl = BUILTIN_SKILLS.find((b) => b.id === id || slugify(b.name) === id);
    if (!tpl) throw new HttpError(404, 'SKILL_NOT_FOUND', `未找到内置技能 ${id}`);
    return this.save({ name: tpl.id, description: tpl.description, body: tpl.body, source: 'builtin', scope: 'user' });
  }

  async seedAllBuiltin(): Promise<number> {
    for (const t of BUILTIN_SKILLS) await this.seedBuiltin(t.id);
    return BUILTIN_SKILLS.length;
  }

  async save(input: { slug?: string; name: string; description?: string; version?: string; body: string; scope?: 'user' | 'project'; projectRoot?: string; source?: string }): Promise<SkillEntry> {
    if (!input.name || !input.name.trim()) throw new HttpError(400, 'BAD_REQUEST', '技能名称不能为空');
    if (!input.body || !input.body.trim()) throw new HttpError(400, 'BAD_REQUEST', '技能正文（SKILL.md 指令内容）不能为空');
    const scope = input.scope === 'project' ? 'project' : 'user';
    let projectRoot = '';
    if (scope === 'project') {
      if (!input.projectRoot) throw new HttpError(400, 'BAD_REQUEST', '项目级技能需要提供 projectRoot');
      projectRoot = assertWithinRoots(input.projectRoot, []);
    }
    const slug = input.slug ? slugify(input.slug) : slugify(input.name);
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)) throw new HttpError(400, 'BAD_SLUG', '技能 slug 非法');
    const dir = scope === 'project' ? path.join(projectRoot, '.nexus', 'skills', slug) : path.join(this.rootDir(), slug);
    const version = input.version?.trim() || '1.0.0';
    const description = input.description?.trim() || `${input.name.trim()} 工作技能`;
    const source = input.source || 'local';
    const displayName = input.name.trim();
    const md = serializeSkillMd({ name: displayName, description, version, source }, input.body);

    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmp = path.join(dir, `SKILL.md.tmp-${process.pid}`);
    fs.writeFileSync(tmp, md, 'utf8');
    fs.renameSync(tmp, path.join(dir, 'SKILL.md'));

    const now = nowIso();
    await this.db.write((d) =>
      d.prepare(`INSERT INTO skill_library (slug, scope, project_root, name, description, version, source, dir_path, body, synced_targets, is_third_party, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT synced_targets FROM skill_library WHERE slug=? AND scope=? AND project_root=?), '[]'), ?, ?)
        ON CONFLICT(slug, scope, project_root) DO UPDATE SET name=excluded.name, description=excluded.description, version=excluded.version, source=excluded.source, dir_path=excluded.dir_path, body=excluded.body, is_third_party=excluded.is_third_party, updated_at=excluded.updated_at`)
        .run(slug, scope, projectRoot, displayName, description, version, source, dir, input.body.trim(), slug, scope, projectRoot, source !== 'local' && source !== 'builtin' ? 1 : 0, now),
    );
    return this.get(slug, scope, projectRoot)!;
  }

  async remove(slug: string, scope: 'user' | 'project' = 'user', projectRoot = '', removeFromTargets = false): Promise<void> {
    const entry = this.get(slug, scope, projectRoot);
    if (!entry) throw new HttpError(404, 'SKILL_NOT_FOUND', '技能不存在');
    if (removeFromTargets) {
      for (const t of entry.syncedTargets) {
        const spec = SKILL_TARGETS.find((x) => x.id === t);
        if (!spec) continue;
        const base = scope === 'project' ? path.resolve(projectRoot) : os.homedir();
        const dest = path.join(base, scope === 'project' ? spec.projectRel : spec.globalRel, slug);
        fs.rmSync(dest, { recursive: true, force: true });
      }
    }
    if (entry.dirPath.startsWith(this.rootDir()) || entry.dirPath.includes(`${path.sep}.nexus${path.sep}skills${path.sep}`)) {
      fs.rmSync(entry.dirPath, { recursive: true, force: true });
    }
    await this.db.write((d) => d.prepare('DELETE FROM skill_library WHERE slug = ? AND scope = ? AND project_root = ?').run(slug, scope, projectRoot));
  }

  inspectTargets(slug: string, scope: 'user' | 'project' = 'user', projectRoot = '') {
    const base = scope === 'project' && projectRoot ? path.resolve(projectRoot) : os.homedir();
    const entry = this.get(slug, scope, projectRoot);
    return SKILL_TARGETS.map((t) => {
      const parent = path.join(base, scope === 'project' ? t.projectRel : t.globalRel);
      const resolved = path.join(parent, slug);
      let installedVersion: string | null = null;
      try {
        const metaFile = path.join(resolved, '.skill-meta.json');
        if (fs.existsSync(metaFile)) installedVersion = JSON.parse(fs.readFileSync(metaFile, 'utf8')).version || null;
        else if (fs.existsSync(path.join(resolved, 'SKILL.md'))) installedVersion = parseSkillMd(fs.readFileSync(path.join(resolved, 'SKILL.md'), 'utf8')).version || 'unknown';
      } catch { /* ignore */ }
      return { id: t.id, label: t.label, clients: t.clients, defaultSelected: t.defaultSelected, path: resolved, targetRootExists: fs.existsSync(parent) || fs.existsSync(path.dirname(parent)), installedVersion, synced: Boolean(entry?.syncedTargets.includes(t.id)) };
    });
  }

  async sync(slug: string, scope: 'user' | 'project', projectRoot: string, targetIds: string[], customDirs: string[] = []) {
    const entry = this.get(slug, scope, projectRoot);
    if (!entry) throw new HttpError(404, 'SKILL_NOT_FOUND', '技能不存在');
    const base = scope === 'project' ? path.resolve(projectRoot) : os.homedir();
    const results: { targetId: string; path: string; ok: boolean; error?: string }[] = [];
    const done: string[] = [];

    const copyInto = (destDir: string) => {
      const staging = `${destDir}.nexus-staging-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      fs.mkdirSync(staging, { recursive: true });
      for (const f of fs.readdirSync(entry.dirPath)) {
        const src = path.join(entry.dirPath, f);
        if (fs.statSync(src).isFile() && f.endsWith('.md')) fs.copyFileSync(src, path.join(staging, f));
      }
      if (!fs.existsSync(path.join(staging, 'SKILL.md'))) fs.copyFileSync(path.join(entry.dirPath, 'SKILL.md'), path.join(staging, 'SKILL.md'));
      fs.writeFileSync(path.join(staging, '.skill-meta.json'), JSON.stringify({ slug, version: entry.version, source: 'nexuscontrol', updatedAt: nowIso() }, null, 2), 'utf8');
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.renameSync(staging, destDir);
    };

    for (const tid of targetIds) {
      const spec = SKILL_TARGETS.find((t) => t.id === tid);
      if (!spec) { results.push({ targetId: tid, path: '', ok: false, error: '未知目标' }); continue; }
      const dest = path.join(base, scope === 'project' ? spec.projectRel : spec.globalRel, slug);
      try { copyInto(dest); results.push({ targetId: tid, path: dest, ok: true }); done.push(tid); }
      catch (e) { results.push({ targetId: tid, path: dest, ok: false, error: (e as Error).message }); }
    }
    customDirs.slice(0, 10).forEach((cd, i) => {
      const clean = assertWithinRoots(cd, []);
      const dest = path.join(clean, slug);
      try { copyInto(dest); results.push({ targetId: `custom-${i}`, path: dest, ok: true }); done.push(`custom:${clean}`); }
      catch (e) { results.push({ targetId: `custom-${i}`, path: dest, ok: false, error: (e as Error).message }); }
    });

    const merged = Array.from(new Set([...entry.syncedTargets.filter((t) => !targetIds.includes(t)), ...done.filter((d) => !d.startsWith('custom:'))]));
    await this.db.write((d) => d.prepare('UPDATE skill_library SET synced_targets = ?, updated_at = ? WHERE slug = ? AND scope = ? AND project_root = ?').run(JSON.stringify(merged), nowIso(), slug, scope, projectRoot));
    return { results, syncedTargets: merged };
  }

  /** 支持 SKILL.md 直链、zip 包、GitHub 目录/仓库地址导入 */
  async importFromUrl(rawUrl: string, opts: { scope?: 'user' | 'project'; projectRoot?: string; sha256?: string; githubToken?: string; allowPrivate?: boolean } = {}): Promise<SkillEntry> {
    const u = assertSafeUrl(rawUrl, Boolean(opts.allowPrivate));
    const scope = opts.scope === 'project' ? 'project' : 'user';
    const pr = opts.projectRoot || '';
    const headers: Record<string, string> = { 'user-agent': 'nexuscontrol-skill-importer' };
    if (opts.githubToken && /github\.com|githubusercontent\.com/i.test(u.hostname)) headers.authorization = `Bearer ${opts.githubToken}`;

    const ghMatch = /^\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.+))?/.exec(u.pathname);
    let downloadUrl = rawUrl;
    let archiveMode: 'raw' | 'tgz' | 'zip' = 'raw';
    let subDir = '';
    let defaultName = '';

    if (ghMatch) {
      const [, owner, repo, ref, p] = ghMatch;
      archiveMode = 'tgz';
      subDir = (p || '').replace(/^\/+|\/+$/g, '');
      defaultName = subDir ? subDir.split('/').pop()! : repo;
      downloadUrl = `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(ref)}`;
      assertSafeUrl(downloadUrl, false);
    } else if (/\.(zip)(\?|$)/i.test(u.pathname) || u.pathname.endsWith('.zip')) {
      archiveMode = 'zip';
      defaultName = path.basename(u.pathname, '.zip');
    } else if (/\.(tar\.gz|tgz)(\?|$)/i.test(u.pathname)) {
      archiveMode = 'tgz';
      defaultName = path.basename(u.pathname).replace(/\.(tar\.gz|tgz).*$/, '');
    }

    const res = await fetch(downloadUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new HttpError(502, 'DOWNLOAD_FAILED', `下载技能失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 16 * 1024 * 1024) throw new HttpError(413, 'TOO_LARGE', '技能包超过 16MB 上限');
    if (opts.sha256) {
      if (!/^[0-9a-f]{64}$/i.test(opts.sha256)) throw new HttpError(400, 'BAD_SHA256', 'SHA-256 必须是 64 位十六进制');
      if (sha256Hex(buf) !== opts.sha256.toLowerCase()) throw new HttpError(400, 'SHA256_MISMATCH', '技能包 SHA-256 校验失败');
    }

    if (archiveMode === 'raw') {
      const parsed = parseSkillMd(buf.toString('utf8'));
      const fallback = u.pathname.split('/').filter(Boolean).slice(-2, -1)[0] || defaultName || 'remote-skill';
      return this.save({
        name: parsed.name || fallback,
        description: parsed.description || `从 ${u.hostname} 导入的技能`,
        version: parsed.version || '1.0.0',
        body: parsed.body,
        source: rawUrl,
        scope, projectRoot: pr,
      });
    }

    const tmp = fs.mkdtempSync(path.join(this.cfg.dataDir, 'skill-import-'));
    try {
      if (archiveMode === 'tgz') extractTarGz(buf, tmp);
      else {
        const files = unzipSync(new Uint8Array(buf));
        let total = 0;
        for (const [name, data] of Object.entries(files)) {
          if (name.endsWith('/')) continue;
          const dest = path.resolve(tmp, name);
          if (!dest.startsWith(tmp + path.sep)) throw new HttpError(400, 'ZIP_SLIP', '压缩包包含越界路径');
          total += data.length;
          if (total > 40 * 1024 * 1024) throw new HttpError(413, 'TOO_LARGE', '解压后体积超限');
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, data);
        }
      }
      // 寻找 SKILL.md（优先匹配 subDir）
      const candidates: string[] = [];
      const walk = (dir: string, depth: number) => {
        if (depth > 8 || candidates.length > 500) return;
        for (const f of fs.readdirSync(dir)) {
          const full = path.join(dir, f);
          if (fs.statSync(full).isDirectory()) walk(full, depth + 1);
          else if (f === 'SKILL.md') candidates.push(full);
        }
      };
      walk(tmp, 0);
      const chosen = subDir
        ? candidates.find((c) => path.relative(tmp, path.dirname(c)).endsWith(subDir)) || candidates[0]
        : candidates.sort((a, b) => a.length - b.length)[0];
      if (!chosen) throw new HttpError(400, 'NO_SKILL_MD', '包内未找到 SKILL.md 文件');
      const parsed = parseSkillMd(fs.readFileSync(chosen, 'utf8'));
      const slug = slugify(parsed.name || subDir.split('/').pop() || defaultName || 'skill');
      const saved = await this.save({ slug, name: parsed.name || slug, description: parsed.description, version: parsed.version || '1.0.0', body: parsed.body, source: `marketplace:${u.hostname}`, scope, projectRoot: pr });
      // 附带复制 SKILL.md 同目录下的参考资料文件（md/txt/json/yaml 小文件）
      const srcDir = path.dirname(chosen);
      for (const f of fs.readdirSync(srcDir)) {
        if (f === 'SKILL.md') continue;
        const src = path.join(srcDir, f);
        const st = fs.statSync(src);
        if (st.isFile() && /\.(md|txt|json|ya?ml|sh)$/i.test(f) && st.size < 256 * 1024) {
          try { fs.copyFileSync(src, path.join(saved.dirPath, f)); } catch { /* ignore */ }
        }
      }
      return this.get(saved.slug, saved.scope, saved.projectRoot)!;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** 供 Bot 注入提示词的技能正文汇总 */
  collectPromptBodies(slugs: string[]): string {
    const parts: string[] = [];
    let total = 0;
    for (const slug of slugs.slice(0, 12)) {
      const e = this.get(slug) || this.list().find((x) => x.slug === slug);
      if (!e) continue;
      const body = this.readBody(e).slice(0, 8000);
      const chunk = `## 工作技能：${e.name}\n${e.description}\n\n${body}\n`;
      if (total + chunk.length > 30000) break;
      parts.push(chunk);
      total += chunk.length;
    }
    return parts.join('\n---\n\n');
  }
}
