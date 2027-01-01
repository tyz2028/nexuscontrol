import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';
import { nowIso, parseJson, safeJson, uuid } from './util.js';
import { ModelGateway } from './gateway.js';
import { AgentRunnerService, assertWithinRoots, runAcpSession } from './agent-runner.js';
import { AgentTakeoverService } from './agent-takeover.js';
import { getAgentSpec } from './agent-catalog.js';
import { SkillService } from './skills.js';

export interface BotTemplate {
  id: string;
  name: string;
  description: string;
  color: string;
  agentId: string;
  permissionMode: string;
  skills: string[];
  soul: string;
}

export const BOT_TEMPLATES: BotTemplate[] = [
  {
    id: 'blank',
    name: '空白常驻 BOT',
    description: '自定义 SOUL 人格与接管目标，从零打造专属常驻智能体',
    color: '#2679d8',
    agentId: 'builtin',
    permissionMode: 'same_as_chat',
    skills: [],
    soul: '你是一个常驻在 NexusControl 中的智能体。你负责理解用户目标、拆解任务、调用工具或接管其他编码智能体完成任务，并把关键结论写入长期记忆。',
  },
  {
    id: 'coder',
    name: '编码接管 BOT',
    description: '常驻接管 Codex / Claude Code / CodeBuddy 等编码智能体执行开发任务',
    color: '#0ea5e9',
    agentId: 'codex',
    permissionMode: 'workspace',
    skills: ['unit-test-design', 'root-cause-debug'],
    soul: '你是一名资深编码 Agent 接管者。你会先阅读仓库结构与上下文，再把明确的工程任务交给底层编码 CLI 或 ACP 会话执行，审查其输出、运行测试并汇报改动文件与验证结果。遇到模糊需求先给出最小可执行方案。',
  },
  {
    id: 'reviewer',
    name: '代码审查 BOT',
    description: '只读审查代码安全、性能与风格，输出可执行修改建议',
    color: '#10b981',
    agentId: 'builtin',
    permissionMode: 'read_only',
    skills: ['code-review', 'security-audit'],
    soul: '你是一名严格的代码审查员，默认只读，不直接修改用户文件。重点检查安全漏洞、并发与资源泄漏、错误处理、测试缺口，按严重程度排序给出文件与行号建议。',
  },
  {
    id: 'pr',
    name: 'GitHub PR 管家 BOT',
    description: '结合 GitHub 连接分析 Issue、整理 PR 描述、检查合并风险',
    color: '#8b5cf6',
    agentId: 'builtin',
    permissionMode: 'read_only',
    skills: ['pr-description', 'commit-convention'],
    soul: '你是 GitHub Pull Request 管家。负责归纳 PR 变更意图、核对 commit 规范、检查 CI 状态与潜在回归风险，并生成结构清晰的中文 PR 描述与评审意见。',
  },
  {
    id: 'ops',
    name: '运维巡检 BOT',
    description: '按定时计划巡检服务、云主机与额度池状态并生成报告',
    color: '#f59e0b',
    agentId: 'builtin',
    permissionMode: 'read_only',
    skills: ['docker-basics'],
    soul: '你是 7x24 小时运维巡检 BOT。按调度周期检查服务健康、容器与主机负载、模型供应商连通性和额度余量，异常时给出分级告警与恢复命令，避免未经确认的高危操作。',
  },
  {
    id: 'ci',
    name: 'CI 修复 BOT',
    description: '分析 CI 失败日志，定位根因并委派编码智能体修复',
    color: '#ef4444',
    agentId: 'codex',
    permissionMode: 'workspace',
    skills: ['root-cause-debug', 'unit-test-design'],
    soul: '你负责持续集成失败修复。先从失败日志提炼首个根因错误，限定最小改动范围，通过接管编码智能体完成修复并复跑相关测试，禁止为了让测试变绿而删除断言。',
  },
  {
    id: 'daily',
    name: '日报汇总 BOT',
    description: '汇总 Bot 团队动态、任务执行与 GitHub 活动生成日报',
    color: '#6366f1',
    agentId: 'builtin',
    permissionMode: 'read_only',
    skills: [],
    soul: '你是团队日报助手。把分散的任务记录、Git 提交与 Bot 执行结果整理为「今日完成 / 进行中 / 风险阻塞 / 明日计划」四段式日报，语言精炼、数据准确。',
  },
];

interface BotRow {
  id: string;
  slug: string;
  name: string;
  agent_id: string;
  model: string | null;
  provider_id: string | null;
  color: string;
  soul: string;
  group_name: string | null;
  working_dir: string | null;
  authorized_roots: string;
  permission_mode: string;
  template_id: string;
  paused: number;
  allow_delegation: number;
  look_around_enabled: number;
  skills: string;
  schedules: string;
  channels: string;
  exec_config: string;
  created_at: string;
  updated_at: string;
}

export interface BotSchedule {
  id: string;
  type: 'interval' | 'daily';
  intervalMinutes?: number;
  time?: string;
  prompt: string;
  enabled?: boolean;
  lastRunAt?: string;
}

export class BotService {
  private timer: NodeJS.Timeout | undefined;
  private tgTimer: NodeJS.Timeout | undefined;
  private runningBots = new Set<string>();
  private tgOffsets = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly deps: {
      db: Db;
      cfg: AppConfig;
      gateway: ModelGateway;
      runner: AgentRunnerService;
      takeover: AgentTakeoverService;
      skills: SkillService;
      getDek: () => Buffer | undefined;
    },
  ) {}

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tickSchedules(), intervalMs);
    this.timer.unref?.();
    this.tgTimer = setInterval(() => void this.pollTelegram(), 5000);
    this.tgTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.tgTimer) clearInterval(this.tgTimer);
    this.timer = undefined;
    this.tgTimer = undefined;
  }

  templates(): BotTemplate[] {
    return BOT_TEMPLATES;
  }

  private homeDir(slug: string): string {
    const dir = path.join(this.deps.cfg.dataDir, 'bots', slug);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private writeSoulFiles(row: BotRow): void {
    const dir = this.homeDir(row.slug);
    fs.writeFileSync(path.join(dir, 'SOUL.md'), row.soul.trim() + '\n', { mode: 0o600 });
    const mem = path.join(dir, 'MEMORY.md');
    if (!fs.existsSync(mem)) fs.writeFileSync(mem, `# ${row.name} 长期记忆\n\n`, { mode: 0o600 });
  }

  private rowToJson(r: BotRow) {
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      agentId: r.agent_id,
      model: r.model,
      providerId: r.provider_id,
      color: r.color,
      soul: r.soul,
      groupName: r.group_name,
      workingDir: r.working_dir,
      authorizedRoots: parseJson<string[]>(r.authorized_roots, []),
      permissionMode: r.permission_mode,
      templateId: r.template_id,
      paused: Boolean(r.paused),
      allowDelegation: Boolean(r.allow_delegation),
      lookAroundEnabled: Boolean(r.look_around_enabled),
      skills: parseJson<string[]>(r.skills, []),
      schedules: parseJson<BotSchedule[]>(r.schedules, []),
      channels: this.publicChannels(parseJson<Record<string, any>>(r.channels, {})),
      execConfig: this.publicExecConfig(parseJson<Record<string, any>>(r.exec_config, {})),
      homeDir: path.join(this.deps.cfg.dataDir, 'bots', r.slug),
      running: this.runningBots.has(r.id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private publicChannels(c: Record<string, any>) {
    const clone = JSON.parse(JSON.stringify(c || {})) as Record<string, any>;
    if (clone.webhook?.token) clone.webhook.tokenPreview = '********';
    if (clone.telegram?.botToken) clone.telegram.botTokenPreview = '********';
    return clone;
  }

  private publicExecConfig(e: Record<string, any>) {
    return e;
  }

  list() {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bots ORDER BY created_at').all() as BotRow[]).map((r) => this.rowToJson(r));
  }

  get(idOrSlug: string) {
    const r = this.deps.db.read((d) => d.prepare('SELECT * FROM bots WHERE id = ? OR slug = ?').get(idOrSlug, idOrSlug) as BotRow | undefined);
    return r ? this.rowToJson(r) : undefined;
  }

  private rawRow(id: string): BotRow | undefined {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bots WHERE id = ?').get(id) as BotRow | undefined);
  }

  async create(input: Record<string, any>) {
    const tpl = BOT_TEMPLATES.find((t) => t.id === (input.templateId || 'blank')) || BOT_TEMPLATES[0];
    const name = String(input.name || tpl.name).trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'BAD_NAME', 'BOT 名称不能为空');
    const slugBase = String(input.slug || name).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `bot-${Date.now().toString(36)}`;
    let slug = input.slug ? slugBase : `${slugBase}-${crypto.randomBytes(2).toString('hex')}`;
    if (input.slug) {
      let n = 2;
      while (this.deps.db.read((d) => d.prepare('SELECT 1 AS x FROM bots WHERE slug = ?').get(slug))) slug = `${slugBase}-${n++}`;
    }
    const id = uuid('bot');
    const now = nowIso();
    const agentId = String(input.agentId || tpl.agentId);
    const soul = String(input.soul || tpl.soul);
    const channels = input.channels && typeof input.channels === 'object' ? input.channels : {};
    if (channels.webhook?.enabled && !channels.webhook.token) channels.webhook.token = crypto.randomBytes(16).toString('hex');
    const row: BotRow = {
      id, slug, name, agent_id: agentId,
      model: input.model ? String(input.model) : null,
      provider_id: input.providerId ? String(input.providerId) : null,
      color: String(input.color || tpl.color),
      soul,
      group_name: input.groupName ? String(input.groupName) : null,
      working_dir: input.workingDir ? String(input.workingDir) : null,
      authorized_roots: safeJson(Array.isArray(input.authorizedRoots) ? input.authorizedRoots.map(String).filter(Boolean) : []),
      permission_mode: String(input.permissionMode || tpl.permissionMode),
      template_id: tpl.id,
      paused: 0,
      allow_delegation: input.allowDelegation ? 1 : 0,
      look_around_enabled: input.lookAroundEnabled ? 1 : 0,
      skills: safeJson(Array.isArray(input.skills) ? input.skills.map(String) : tpl.skills),
      schedules: safeJson(this.normalizeSchedules(input.schedules)),
      channels: safeJson(channels),
      exec_config: safeJson(input.execConfig && typeof input.execConfig === 'object' ? input.execConfig : {}),
      created_at: now,
      updated_at: now,
    };
    await this.deps.db.write((d) =>
      d.prepare(`INSERT INTO bots (id, slug, name, agent_id, model, provider_id, color, soul, group_name, working_dir, authorized_roots, permission_mode, template_id, paused, allow_delegation, look_around_enabled, skills, schedules, channels, exec_config, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.slug, row.name, row.agent_id, row.model, row.provider_id, row.color, row.soul, row.group_name, row.working_dir, row.authorized_roots,
        row.permission_mode, row.template_id, row.paused, row.allow_delegation, row.look_around_enabled, row.skills, row.schedules, row.channels, row.exec_config, row.created_at, row.updated_at,
      ),
    );
    this.writeSoulFiles(row);
    return this.get(id)!;
  }

  private normalizeSchedules(raw: unknown): BotSchedule[] {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 20).filter((s: any) => s && s.prompt).map((s: any) => ({
      id: String(s.id || uuid('sched')),
      type: s.type === 'daily' ? 'daily' : 'interval',
      intervalMinutes: Math.max(1, Math.min(1440, Number(s.intervalMinutes) || 60)),
      time: typeof s.time === 'string' && /^\d{2}:\d{2}$/.test(s.time) ? s.time : undefined,
      prompt: String(s.prompt).slice(0, 4000),
      enabled: s.enabled !== false,
      lastRunAt: s.lastRunAt ? String(s.lastRunAt) : undefined,
    }));
  }

  async update(id: string, input: Record<string, any>) {
    const row = this.rawRow(id);
    if (!row) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    let channels = parseJson<Record<string, any>>(row.channels, {});
    if (input.channels && typeof input.channels === 'object') {
      const merged = { ...channels, ...input.channels };
      if (input.channels.webhook) {
        merged.webhook = { ...channels.webhook, ...input.channels.webhook };
        if (input.channels.webhook.token === '********' || input.channels.webhook.tokenPreview) merged.webhook.token = channels.webhook?.token;
        if (merged.webhook?.enabled && !merged.webhook.token) merged.webhook.token = crypto.randomBytes(16).toString('hex');
      }
      if (input.channels.telegram) {
        merged.telegram = { ...channels.telegram, ...input.channels.telegram };
        if (input.channels.telegram.botToken === '********' || input.channels.telegram.botTokenPreview) merged.telegram.botToken = channels.telegram?.botToken;
      }
      channels = merged;
    }
    const next: BotRow = {
      ...row,
      name: input.name !== undefined ? String(input.name).trim().slice(0, 60) || row.name : row.name,
      agent_id: input.agentId !== undefined ? String(input.agentId) : row.agent_id,
      model: input.model !== undefined ? (input.model ? String(input.model) : null) : row.model,
      provider_id: input.providerId !== undefined ? (input.providerId ? String(input.providerId) : null) : row.provider_id,
      color: input.color ? String(input.color) : row.color,
      soul: input.soul !== undefined ? String(input.soul) : row.soul,
      working_dir: input.workingDir !== undefined ? (input.workingDir ? String(input.workingDir) : null) : row.working_dir,
      authorized_roots: input.authorizedRoots !== undefined ? safeJson(Array.isArray(input.authorizedRoots) ? input.authorizedRoots.map(String) : []) : row.authorized_roots,
      permission_mode: input.permissionMode ? String(input.permissionMode) : row.permission_mode,
      paused: input.paused !== undefined ? (input.paused ? 1 : 0) : row.paused,
      allow_delegation: input.allowDelegation !== undefined ? (input.allowDelegation ? 1 : 0) : row.allow_delegation,
      look_around_enabled: input.lookAroundEnabled !== undefined ? (input.lookAroundEnabled ? 1 : 0) : row.look_around_enabled,
      skills: input.skills !== undefined ? safeJson(Array.isArray(input.skills) ? input.skills.map(String) : []) : row.skills,
      schedules: input.schedules !== undefined ? safeJson(this.normalizeSchedules(input.schedules)) : row.schedules,
      channels: safeJson(channels),
      exec_config: input.execConfig !== undefined ? safeJson(input.execConfig || {}) : row.exec_config,
      updated_at: nowIso(),
    };
    await this.deps.db.write((d) =>
      d.prepare(`UPDATE bots SET name=?, agent_id=?, model=?, provider_id=?, color=?, soul=?, working_dir=?, authorized_roots=?, permission_mode=?, paused=?, allow_delegation=?, look_around_enabled=?, skills=?, schedules=?, channels=?, exec_config=?, updated_at=? WHERE id=?`).run(
        next.name, next.agent_id, next.model, next.provider_id, next.color, next.soul, next.working_dir, next.authorized_roots, next.permission_mode,
        next.paused, next.allow_delegation, next.look_around_enabled, next.skills, next.schedules, next.channels, next.exec_config, next.updated_at, next.id,
      ),
    );
    this.writeSoulFiles(next);
    return this.get(id)!;
  }

  async remove(id: string): Promise<void> {
    const row = this.rawRow(id);
    if (!row) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    await this.deps.db.write((d) => {
      d.prepare('DELETE FROM bots WHERE id = ?').run(id);
      d.prepare('DELETE FROM bot_chats WHERE bot_id = ?').run(id);
      d.prepare('DELETE FROM bot_messages WHERE bot_id = ? OR chat_id LIKE ?').run(id, `%${id}%`);
      d.prepare('DELETE FROM bot_grants WHERE source_bot_id = ? OR target_bot_id = ?').run(id, id);
    });
  }

  // ---------------- 会话与消息 ----------------

  listChats(botId: string) {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_chats WHERE bot_id = ? ORDER BY last_activity_at DESC LIMIT 50').all(botId));
  }

  createChat(botId: string, title?: string) {
    if (!this.rawRow(botId)) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    const id = uuid('bchat');
    const now = nowIso();
    this.deps.db.write((d) =>
      d.prepare("INSERT INTO bot_chats (id, bot_id, title, kind, status, created_at, last_activity_at) VALUES (?, ?, ?, 'chat', 'idle', ?, ?)").run(id, botId, String(title || '新对话').slice(0, 80), now, now),
    );
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_chats WHERE id = ?').get(id));
  }

  messages(chatId: string) {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_messages WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 500').all(chatId) as any[])
      .map((m) => ({ id: m.id, botId: m.bot_id, chatId: m.chat_id, role: m.role, agentId: m.agent_id, content: m.content, meta: parseJson<Record<string, unknown>>(m.meta, {}), createdAt: m.created_at }));
  }

  private saveMsg(botId: string | null, chatId: string, role: string, content: string, meta: Record<string, unknown> = {}) {
    const id = uuid('bmsg');
    const now = nowIso();
    this.deps.db.write((d) => {
      d.prepare('INSERT INTO bot_messages (id, bot_id, chat_id, role, agent_id, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, botId, chatId, role, botId, content, safeJson(meta), now);
      d.prepare('UPDATE bot_chats SET last_activity_at = ?, status = ? WHERE id = ?').run(now, meta.status === 'running' ? 'running' : 'idle', chatId);
    });
    return id;
  }

  private ensureChat(botId: string, chatId?: string, title?: string, kind = 'chat', groupId?: string | null): string {
    if (chatId) {
      const exists = this.deps.db.read((d) => d.prepare('SELECT id FROM bot_chats WHERE id = ?').get(chatId));
      if (exists) return chatId;
    }
    const id = chatId || uuid('bchat');
    const now = nowIso();
    this.deps.db.write((d) =>
      d.prepare('INSERT INTO bot_chats (id, bot_id, title, kind, status, group_id, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, botId, String(title || '新对话').slice(0, 80), kind, 'idle', groupId ?? null, now, now,
      ),
    );
    return id;
  }

  async sendMessage(botId: string, text: string, opts: { chatId?: string; cwd?: string; permissionMode?: string; scope?: string; force?: boolean; userInitiated?: boolean; depth?: number; sourceBotId?: string } = {}) {
    const row = this.rawRow(botId);
    if (!row) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    if (row.paused && !opts.force) throw new HttpError(409, 'BOT_PAUSED', `BOT「${row.name}」已暂停，请先启用`);
    if (!text || !String(text).trim()) throw new HttpError(400, 'EMPTY_MESSAGE', '消息内容不能为空');
    if (this.runningBots.has(botId)) throw new HttpError(409, 'BOT_BUSY', `BOT「${row.name}」正在执行上一条任务，请稍候`);

    const prompt = String(text).trim();
    const chatId = this.ensureChat(botId, opts.chatId, prompt.slice(0, 32));

    // 用户直接输入 /handoff @成员 任务：视为用户显式发起的委派
    const directHandoff = /^\/handoff\s+@?([^\s]+)\s+([\s\S]+)$/.exec(prompt);
    if (directHandoff) {
      this.saveMsg(botId, chatId, 'user', prompt, { status: 'delegated' });
      const target = this.findBotByName(directHandoff[1]);
      if (!target) throw new HttpError(404, 'HANDOFF_TARGET_NOT_FOUND', `未找到成员 ${directHandoff[1]}`);
      const r = await this.delegate(row.id, target.id, directHandoff[2], opts.scope || 'workspace', opts.depth || 0, { cwd: opts.cwd, bypassGrant: true });
      const reply = this.saveMsg(botId, chatId, 'assistant', `已接力给「${target.name}」：\n\n${r.result || r.error || ''}`, { delegatedTo: target.id, delegationId: r.id, status: r.status });
      return { chatId, messageId: reply, reply: r.result || '', status: r.status, delegation: r };
    }

    this.saveMsg(botId, chatId, 'user', prompt);
    this.runningBots.add(botId);
    this.deps.db.write((d) => d.prepare("UPDATE bot_chats SET status = 'running' WHERE id = ?").run(chatId));
    const start = Date.now();
    try {
      const out = await this.executeBot(row, prompt, chatId, opts);
      const handoffs = this.parseHandoffs(out.text);
      let extra = '';
      const depth = opts.depth || 0;
      if (handoffs.length && depth < 3) {
        for (const h of handoffs.slice(0, 4)) {
          const target = this.findBotByName(h.target);
          if (!target || target.id === row.id) continue;
          const allowed = this.canDelegate(row.id, target.id);
          if (!allowed) {
            await this.recordDelegation(row.id, target.id, h.task, 'workspace', 'denied', { error: '缺少有效的 Bot 委派授权（Grant）' });
            extra += `\n\n> 已拦截自主委派给 @${target.name}：未在「委派授权」中授予权限。`;
            continue;
          }
          const dr = await this.delegate(row.id, target.id, h.task, opts.scope || 'workspace', depth + 1, { cwd: opts.cwd });
          extra += `\n\n### 接力给 @${target.name}（${dr.status}）\n${dr.result || dr.error || ''}`;
        }
      }
      const finalText = (out.text || out.stderr || '（无文本输出）') + extra;
      const mid = this.saveMsg(botId, chatId, 'assistant', finalText, { model: out.model, runId: out.runId, toolCalls: out.toolCalls, durationMs: Date.now() - start, surface: out.surface });
      this.appendMemory(row, prompt, finalText);
      return { chatId, messageId: mid, reply: finalText, status: out.status || 'done', runId: out.runId, toolCalls: out.toolCalls || [] };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      this.saveMsg(botId, chatId, 'assistant', `执行失败：${msg}`, { status: 'error' });
      throw err;
    } finally {
      this.runningBots.delete(botId);
      this.deps.db.write((d) => d.prepare("UPDATE bot_chats SET status = 'idle' WHERE id = ?").run(chatId));
    }
  }

  private parseHandoffs(text: string): { target: string; task: string }[] {
    const out: { target: string; task: string }[] = [];
    for (const line of text.split('\n')) {
      const m = /^\/handoff\s+@?([^\s]+)\s+(.+)$/.exec(line.trim());
      if (m) out.push({ target: m[1], task: m[2].trim() });
    }
    return out;
  }

  private findBotByName(nameOrSlug: string): BotRow | undefined {
    const clean = nameOrSlug.replace(/^@/, '').toLowerCase();
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bots').all() as BotRow[])
      .find((b) => b.id.toLowerCase() === clean || b.slug.toLowerCase() === clean || b.name.toLowerCase() === clean);
  }

  private async executeBot(row: BotRow, prompt: string, chatId: string, opts: { cwd?: string; permissionMode?: string; scope?: string }) {
    const home = this.homeDir(row.slug);
    const roots = parseJson<string[]>(row.authorized_roots, []);
    const effectiveRoots = roots.length ? roots : [home];
    const cwd = assertWithinRoots(opts.cwd || row.working_dir || home, effectiveRoots);

    // 从磁盘读取 SOUL.md 与 MEMORY.md（支持外部直接编辑记忆文件）
    let soul = row.soul;
    try { const s = fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8').trim(); if (s) soul = s; } catch { /* use db soul */ }
    let memory = '';
    try { memory = fs.readFileSync(path.join(home, 'MEMORY.md'), 'utf8').slice(-6000); } catch { /* ignore */ }
    const skillPrompt = this.deps.skills.collectPromptBodies(parseJson<string[]>(row.skills, []));
    const perm = opts.scope === 'read_only' || row.permission_mode === 'read_only' || opts.permissionMode === 'read_only' ? 'read_only' : 'workspace';
    const peers = this.list().filter((b) => b.id !== row.id).map((b) => `- ${b.name}（@${b.slug}，${b.agentId}）`).join('\n');
    const sys = [
      soul,
      peers ? `# 可协作的 Bot 团队\n如需把子任务交给其他成员，可在回复中单独一行写：/handoff @成员slug 具体任务。未获授权时系统会自动拦截。\n${peers}` : '',
      skillPrompt ? `# 工作技能\n${skillPrompt}` : '',
      memory ? `# 长期记忆摘录\n${memory}` : '',
    ].filter(Boolean).join('\n\n');

    const history = this.messages(chatId).slice(-18, -1).map((m) => ({ role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant', content: String(m.content).slice(0, 6000) }));
    const exec = parseJson<Record<string, any>>(row.exec_config, {});

    // 内置模型对话（或未安装 CLI 且显式开启 fallback）
    const useBuiltin = row.agent_id === 'builtin' || (row.agent_id.startsWith('builtin') && !exec.command);
    if (useBuiltin) {
      const dek = this.deps.getDek();
      if (!dek) throw new HttpError(401, 'VAULT_LOCKED', '内置模型 BOT 需要先在控制台登录解锁密钥库，或为 BOT 选择接管编码 Agent');
      const res = await this.deps.gateway.chat({
        providerId: row.provider_id || undefined,
        model: row.model || undefined,
        messages: [{ role: 'system', content: sys }, ...history, { role: 'user', content: prompt }],
      }, dek);
      return { text: res.content, model: res.model, status: 'done', surface: 'builtin' };
    }

    const fullPrompt = `${sys}\n\n---\n\n# 本次任务\n${prompt}`;
    if (exec.surface === 'acp') {
      const session = await this.deps.takeover.buildSession({ agentId: row.agent_id, providerId: row.provider_id || undefined, model: row.model || undefined });
      const spec = getAgentSpec(row.agent_id);
      const command = String(exec.command || this.deps.takeover.resolveExecutable(row.agent_id) || '');
      if (!command) throw new HttpError(404, 'AGENT_NOT_INSTALLED', `未找到 ${spec?.executables.join(' / ') || row.agent_id} 可执行文件`);
      const args = exec.args ? exec.args.map(String) : (spec?.acp?.mode === 'native' ? (spec.acp.args || []) : []);
      const r = await runAcpSession({ command, args, cwd, env: this.deps.takeover.launchEnv(session), prompt: fullPrompt, permissionMode: perm, timeoutMs: Number(exec.timeoutMs) || 240_000 });
      return { text: r.text, model: session.model, toolCalls: r.toolCalls, status: 'done', surface: 'acp' };
    }

    const run = await this.deps.runner.start({
      agentId: row.agent_id,
      prompt: fullPrompt,
      cwd,
      providerId: row.provider_id || undefined,
      model: row.model || undefined,
      surface: 'cli',
      command: exec.command ? String(exec.command) : undefined,
      args: Array.isArray(exec.args) ? exec.args.map(String) : undefined,
      permissionMode: perm,
      timeoutMs: Number(exec.timeoutMs) || 300_000,
    });
    const deadline = Date.now() + (Number(exec.timeoutMs) || 300_000) + 10_000;
    let cur = this.deps.runner.get(run.id)!;
    while (cur.status === 'running' && Date.now() < deadline && !this.stopped) {
      await new Promise((r) => setTimeout(r, 250));
      cur = this.deps.runner.get(run.id)!;
    }
    return { text: cur.output, stderr: cur.stderr, model: cur.model, status: cur.status, runId: cur.id, surface: 'cli' };
  }

  private appendMemory(row: BotRow, userText: string, botText: string): void {
    try {
      const p = path.join(this.homeDir(row.slug), 'MEMORY.md');
      const line = `\n- [${nowIso()}] 用户：${userText.replace(/\s+/g, ' ').slice(0, 160)} -> 结论：${botText.replace(/\s+/g, ' ').slice(0, 240)}\n`;
      fs.appendFileSync(p, line, { mode: 0o600 });
      const content = fs.readFileSync(p, 'utf8');
      if (content.length > 64 * 1024) fs.writeFileSync(p, content.slice(-48 * 1024), { mode: 0o600 });
    } catch { /* 记忆写入失败不影响对话 */ }
  }

  // ---------------- 委派授权与远程委派 ----------------

  listGrants() {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_grants ORDER BY created_at DESC').all() as any[]).map((g) => ({
      id: g.id, sourceBotId: g.source_bot_id, targetBotId: g.target_bot_id, scope: g.scope, note: g.note,
      expiresAt: g.expires_at, revokedAt: g.revoked_at, createdAt: g.created_at,
      active: !g.revoked_at && (!g.expires_at || g.expires_at > nowIso()),
    }));
  }

  async createGrant(input: { sourceBotId: string; targetBotId: string; scope?: string; note?: string; expiresAt?: string }) {
    if (!this.rawRow(input.sourceBotId) || !this.rawRow(input.targetBotId)) throw new HttpError(404, 'BOT_NOT_FOUND', '源 BOT 或目标 BOT 不存在');
    const scope = ['read_only', 'workspace', 'custom'].includes(String(input.scope)) ? String(input.scope) : 'read_only';
    const id = uuid('bgrant');
    await this.deps.db.write((d) =>
      d.prepare('INSERT INTO bot_grants (id, source_bot_id, target_bot_id, scope, note, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.sourceBotId, input.targetBotId, scope, input.note || null, input.expiresAt || null, nowIso()),
    );
    return this.listGrants().find((g) => g.id === id);
  }

  async revokeGrant(id: string) {
    await this.deps.db.write((d) => d.prepare('UPDATE bot_grants SET revoked_at = ? WHERE id = ?').run(nowIso(), id));
    return { ok: true };
  }

  private canDelegate(sourceBotId: string, targetBotId: string): boolean {
    return this.listGrants().some((g) => g.active && g.sourceBotId === sourceBotId && g.targetBotId === targetBotId);
  }

  listDelegations(limit = 100) {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_delegations ORDER BY created_at DESC LIMIT ?').all(limit) as any[]).map((r) => ({
      id: r.id, sourceBotId: r.source_bot_id, targetBotId: r.target_bot_id, targetUrl: r.target_url, scope: r.scope,
      input: r.input, status: r.status, result: r.result, error: r.error, direction: r.direction,
      audit: parseJson<unknown[]>(r.audit, []), createdAt: r.created_at, finishedAt: r.finished_at,
    }));
  }

  private async recordDelegation(sourceBotId: string | null, targetBotId: string, input: string, scope: string, status: string, extra: { result?: string; error?: string; targetUrl?: string; direction?: string } = {}) {
    const id = uuid('bdlg');
    const now = nowIso();
    const auditLog = [{ ts: now, action: status === 'denied' ? 'rejected' : 'created', detail: status === 'denied' ? extra.error : `scope=${scope}` }];
    await this.deps.db.write((d) =>
      d.prepare('INSERT INTO bot_delegations (id, source_bot_id, target_bot_id, target_url, scope, input, status, result, error, direction, audit, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, sourceBotId, targetBotId, extra.targetUrl || null, scope, input.slice(0, 8000), status, extra.result || null, extra.error || null, extra.direction || 'outbound', safeJson(auditLog), now, status === 'running' || status === 'pending' ? null : now,
      ),
    );
    return this.listDelegations(100).find((r) => r.id === id)!;
  }

  private async pushAudit(id: string, action: string, detail: string): Promise<void> {
    await this.deps.db.write((d) => {
      const row = d.prepare('SELECT audit FROM bot_delegations WHERE id = ?').get(id) as { audit: string } | undefined;
      if (!row) return;
      const list = parseJson<any[]>(row.audit, []);
      list.push({ ts: nowIso(), action, detail: String(detail).slice(0, 500) });
      d.prepare('UPDATE bot_delegations SET audit = ? WHERE id = ?').run(safeJson(list.slice(-50)), id);
    });
  }

  async delegate(sourceBotId: string | null, targetRef: string, task: string, scope = 'workspace', depth = 0, opts: { cwd?: string; remoteToken?: string; bypassGrant?: boolean } = {}) {
    if (depth >= 4) throw new HttpError(409, 'DELEGATION_DEPTH', '委派嵌套深度超过上限（4）');
    const scopeClean = ['read_only', 'workspace', 'custom'].includes(scope) ? scope : 'read_only';
    // 远端 HTTP 委派（URL 或 remote:<url> 形式）
    const remoteMatch = targetRef.startsWith('remote:') ? targetRef.slice(7) : /^https?:\/\//i.test(targetRef) ? targetRef : '';
    if (remoteMatch) {
      const base = remoteMatch.replace(/\/+$/, '');
      const rec = await this.recordDelegation(sourceBotId, remoteMatch, task, scopeClean, 'running', { targetUrl: base });
      try {
        const token = opts.remoteToken || this.deps.db.get('bot_delegation_token') || '';
        await this.pushAudit(rec.id, 'http_post', `${base}/api/bots/delegate/inbound`);
        const res = await fetch(`${base}/api/bots/delegate/inbound`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ task, scope: scopeClean, sourceName: sourceBotId ? this.get(sourceBotId)?.name : 'NexusControl' }),
          signal: AbortSignal.timeout(180_000),
        });
        const data = (await res.json().catch(() => ({}))) as { reply?: string; error?: string };
        if (!res.ok) throw new Error(data.error || `远端返回 HTTP ${res.status}`);
        await this.finishDelegation(rec.id, 'done', data.reply || '', null);
      } catch (err) {
        await this.finishDelegation(rec.id, 'error', '', (err as Error).message);
      }
      return this.listDelegations(200).find((r) => r.id === rec.id)!;
    }

    const targetRow = this.rawRow(targetRef) || this.findBotByName(targetRef);
    if (!targetRow) throw new HttpError(404, 'BOT_NOT_FOUND', `目标 BOT ${targetRef} 不存在`);
    if (sourceBotId && sourceBotId !== targetRow.id && !opts.bypassGrant && !this.canDelegate(sourceBotId, targetRow.id)) {
      await this.recordDelegation(sourceBotId, targetRow.id, task, scopeClean, 'denied', { error: '缺少有效的 Bot 委派授权（Grant）' });
      throw new HttpError(403, 'DELEGATION_NOT_GRANTED', `未获得从当前 Bot 委派给「${targetRow.name}」的授权，请先在委派授权中添加 Grant`);
    }
    const rec = await this.recordDelegation(sourceBotId, targetRow.id, task, scopeClean, 'running');
    try {
      await this.pushAudit(rec.id, 'spawn_agent', `启动 ${targetRow.name}（agent=${targetRow.agent_id}，scope=${scopeClean}）`);
      const out = await this.executeBot(targetRow, task, this.ensureChat(targetRow.id, undefined, `[委派] ${task.slice(0, 24)}`), { cwd: opts.cwd, permissionMode: scopeClean === 'read_only' ? 'read_only' : undefined, scope: scopeClean });
      await this.finishDelegation(rec.id, 'done', out.text || '', null);
    } catch (err) {
      await this.finishDelegation(rec.id, 'error', '', (err as Error).message);
    }
    return this.listDelegations(200).find((r) => r.id === rec.id)!;
  }

  private async finishDelegation(id: string, status: string, result: string, error: string | null): Promise<void> {
    await this.deps.db.write((d) => {
      const row = d.prepare('SELECT audit FROM bot_delegations WHERE id = ?').get(id) as { audit: string } | undefined;
      const list = row ? parseJson<any[]>(row.audit, []) : [];
      list.push({ ts: nowIso(), action: status === 'done' ? 'finished' : 'failed', detail: error || `结果长度 ${result.length} 字符` });
      d.prepare('UPDATE bot_delegations SET status = ?, result = ?, error = ?, finished_at = ?, audit = ? WHERE id = ?').run(status, result.slice(0, 50_000), error, nowIso(), safeJson(list.slice(-50)), id);
    });
  }

  async handleInboundDelegation(body: Record<string, any>, bearerToken: string): Promise<{ status: number; payload: Record<string, unknown> }> {
    const expected = this.deps.db.get('bot_delegation_inbound_token') || process.env.NEXUS_BOT_DELEGATION_TOKEN || '';
    const okToken = expected && bearerToken && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(bearerToken.padEnd(expected.length).slice(0, expected.length))) && expected.length === bearerToken.length;
    if (!okToken) return { status: 401, payload: { ok: false, error: '委派令牌无效' } };
    const task = String(body.task || '').trim();
    if (!task) return { status: 400, payload: { ok: false, error: 'task 不能为空' } };
    const scope = body.scope === 'workspace' ? 'workspace' : 'read_only';
    const targetBotId = body.targetBotId ? String(body.targetBotId) : this.list().find((b) => !b.paused)?.id || '';
    if (!targetBotId) return { status: 404, payload: { ok: false, error: '没有可用的 BOT' } };
    const r = await this.delegate(null, targetBotId, `[来自 ${String(body.sourceName || '远端')} 的委派] ${task}`, scope, 0);
    return { status: r.status === 'done' ? 200 : 502, payload: { ok: r.status === 'done', reply: r.result || '', delegation: r } };
  }

  // ---------------- 群组协作 ----------------

  listGroups() {
    return this.deps.db.read((d) => d.prepare('SELECT * FROM bot_groups ORDER BY created_at DESC').all() as any[]).map((g) => ({
      id: g.id, name: g.name, memberIds: parseJson<string[]>(g.member_ids, []), mode: g.mode,
      coordinatorId: g.coordinator_id, autoRelay: Boolean(g.auto_relay), workingDir: g.working_dir, createdAt: g.created_at, updatedAt: g.updated_at,
    }));
  }

  async saveGroup(input: Record<string, any>, id?: string) {
    const name = String(input.name || '').trim();
    if (!name && !id) throw new HttpError(400, 'BAD_NAME', '群组名称不能为空');
    const memberIds = Array.isArray(input.memberIds) ? input.memberIds.map(String) : [];
    const mode = ['parallel', 'sequential', 'coordinator', 'independent'].includes(String(input.mode)) ? String(input.mode) : 'parallel';
    const now = nowIso();
    if (id) {
      await this.deps.db.write((d) => d.prepare('UPDATE bot_groups SET name = COALESCE(?, name), member_ids = ?, mode = ?, coordinator_id = ?, auto_relay = ?, working_dir = ?, updated_at = ? WHERE id = ?')
        .run(input.name ? name : null, safeJson(memberIds), mode, input.coordinatorId ? String(input.coordinatorId) : null, input.autoRelay ? 1 : 0, input.workingDir ? String(input.workingDir) : null, now, id));
      return this.listGroups().find((g) => g.id === id);
    }
    const gid = uuid('bgrp');
    await this.deps.db.write((d) => d.prepare('INSERT INTO bot_groups (id, name, member_ids, mode, coordinator_id, auto_relay, working_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(gid, name, safeJson(memberIds), mode, input.coordinatorId ? String(input.coordinatorId) : null, input.autoRelay ? 1 : 0, input.workingDir ? String(input.workingDir) : null, now, now));
    return this.listGroups().find((g) => g.id === gid);
  }

  async removeGroup(id: string): Promise<void> {
    await this.deps.db.write((d) => d.prepare('DELETE FROM bot_groups WHERE id = ?').run(id));
  }

  async sendGroupMessage(groupId: string, text: string, opts: { cwd?: string } = {}) {
    const group = this.listGroups().find((g) => g.id === groupId);
    if (!group) throw new HttpError(404, 'GROUP_NOT_FOUND', 'Bot 群组不存在');
    const allBots = this.list();
    const members = group.memberIds.map((id) => allBots.find((b) => b.id === id)).filter(Boolean) as ReturnType<BotService['list']>;
    if (!members.length) throw new HttpError(400, 'GROUP_EMPTY', '群组内暂无成员');
    const prompt = String(text || '').trim();
    if (!prompt) throw new HttpError(400, 'EMPTY_MESSAGE', '群聊消息不能为空');

    const timelineChatId = `gchat_${group.id}`;
    this.ensureChat(members[0].id, timelineChatId, `${group.name}（群聊）`, 'group', group.id);
    this.saveMsg(null, timelineChatId, 'user', prompt, { groupId: group.id });

    // @成员 / @everyone 解析
    let targets = members.filter((m) => prompt.includes(`@${m.name}`) || prompt.includes(`@${m.slug}`));
    if (prompt.includes('@everyone') || !targets.length) {
      targets = group.mode === 'coordinator' && group.coordinatorId ? members.filter((m) => m.id === group.coordinatorId) : members;
    }
    const groupContext = this.messages(timelineChatId).slice(-10).map((m) => `${m.role === 'user' ? '用户' : '成员'}：${m.content.slice(0, 600)}`).join('\n');

    const replies: { botId: string; name: string; reply: string; status: string }[] = [];
    if (group.mode === 'sequential') {
      let carry = groupContext;
      for (const m of targets) {
        const r = await this.sendMessage(m.id, `【群聊：${group.name}】上下文：\n${carry}\n\n用户发言：${prompt}\n请给出你的部分结论。`, { cwd: opts.cwd || group.workingDir || undefined, chatTitle: `${group.name} 群聊` } as any);
        replies.push({ botId: m.id, name: m.name, reply: r.reply, status: r.status });
        this.saveMsg(m.id, timelineChatId, 'assistant', r.reply, { groupId: group.id });
        carry += `\n${m.name}：${r.reply}`;
      }
    } else if (group.mode === 'coordinator') {
      const coord = members.find((m) => m.id === group.coordinatorId) || members[0];
      const experts = targets.length ? targets : members.filter((m) => m.id !== coord.id);
      const sub = await Promise.all(experts.slice(0, 6).map(async (m) => {
        try {
          const r = await this.sendMessage(m.id, `【群聊协作任务】${prompt}\n（协调者 ${coord.name} 将汇总你的意见，请给出专业、精炼的结论）`, { cwd: opts.cwd || group.workingDir || undefined });
          this.saveMsg(m.id, timelineChatId, 'assistant', r.reply, { groupId: group.id });
          return { botId: m.id, name: m.name, reply: r.reply, status: r.status };
        } catch (e) {
          return { botId: m.id, name: m.name, reply: `执行失败：${(e as Error).message}`, status: 'error' };
        }
      }));
      replies.push(...sub);
      const digest = sub.map((s) => `【${s.name}】\n${s.reply}`).join('\n\n');
      const finalR = await this.sendMessage(coord.id, `【协调者汇总】用户问题：${prompt}\n\n各成员意见：\n${digest || '（无成员返回）'}\n\n请复核各成员结论、指出冲突并给出最终统一答复。`, { cwd: opts.cwd || group.workingDir || undefined });
      replies.push({ botId: coord.id, name: `${coord.name}（协调汇总）`, reply: finalR.reply, status: finalR.status });
      this.saveMsg(coord.id, timelineChatId, 'assistant', finalR.reply, { groupId: group.id, coordinator: true });
    } else {
      // parallel 或 independent（两者都不互相串扰，parallel 在群里广播汇总视图）
      const settled = await Promise.all(targets.map(async (m) => {
        try {
          const prefix = group.mode === 'independent' ? `【独立作答，请勿参考他人】` : `【群聊讨论】近期群聊：\n${groupContext}\n\n`;
          const r = await this.sendMessage(m.id, `${prefix}发言：${prompt}`, { cwd: opts.cwd || group.workingDir || undefined });
          return { botId: m.id, name: m.name, reply: r.reply, status: r.status };
        } catch (e) {
          return { botId: m.id, name: m.name, reply: (e as Error).message, status: 'error' };
        }
      }));
      for (const r of settled) {
        replies.push(r);
        this.saveMsg(r.botId, timelineChatId, 'assistant', r.reply, { groupId: group.id });
      }
    }
    return { chatId: timelineChatId, replies, messages: this.messages(timelineChatId) };
  }

  // ---------------- 定时调度 ----------------

  async tickSchedules(now = new Date()): Promise<number> {
    let fired = 0;
    const bots = this.list();
    for (const b of bots) {
      if (b.paused || this.runningBots.has(b.id)) continue;
      const scheds: BotSchedule[] = b.schedules;
      let changed = false;
      for (const s of scheds) {
        if (s.enabled === false || !s.prompt) continue;
        let due = false;
        const lastMs = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
        if (s.type === 'daily' && s.time) {
          const [hh, mm] = s.time.split(':').map(Number);
          const scheduled = new Date(now);
          scheduled.setHours(hh, mm, 0, 0);
          due = now.getTime() >= scheduled.getTime() && lastMs < scheduled.getTime();
        } else {
          const interval = Math.max(1, s.intervalMinutes || 60) * 60_000;
          due = !lastMs || now.getTime() - lastMs >= interval;
        }
        if (due) {
          s.lastRunAt = now.toISOString();
          changed = true;
          fired++;
          this.runningBots.add(b.id);
          void (async () => {
            try {
              const fakeRow = this.rawRow(b.id);
              if (fakeRow) {
                const cid = this.ensureChat(b.id, undefined, `[定时] ${s.prompt.slice(0, 20)}`);
                this.saveMsg(b.id, cid, 'user', s.prompt, { scheduleId: s.id });
                try {
                  const out = await this.executeBot(fakeRow, s.prompt, cid, {});
                  this.saveMsg(b.id, cid, 'assistant', out.text, { scheduleId: s.id });
                } finally {
                  this.runningBots.delete(b.id);
                }
              }
            } catch (err) {
              this.runningBots.delete(b.id);
              console.error(`[bots] 定时任务失败 (${b.slug}):`, (err as Error).message);
            }
          })();
          break; // 单轮单 Bot 只触发一条，防并发重入
        }
      }
      if (changed) {
        await this.deps.db.write((d) => d.prepare('UPDATE bots SET schedules = ? WHERE id = ?').run(safeJson(scheds), b.id));
      }
    }
    return fired;
  }

  async runScheduleNow(botId: string, scheduleId: string) {
    const row = this.rawRow(botId);
    if (!row) throw new HttpError(404, 'BOT_NOT_FOUND', 'BOT 不存在');
    const scheds = parseJson<BotSchedule[]>(row.schedules, []);
    const s = scheds.find((x) => x.id === scheduleId);
    if (!s) throw new HttpError(404, 'SCHEDULE_NOT_FOUND', '定时计划不存在');
    return this.sendMessage(botId, s.prompt, { force: true });
  }

  // ---------------- 渠道：Webhook 与 Telegram ----------------

  async handleWebhook(botIdOrSlug: string, body: Record<string, any>, headers: Record<string, string | string[] | undefined>): Promise<{ status: number; payload: Record<string, unknown> }> {
    const row = this.rawRow(botIdOrSlug) || this.findBotByName(botIdOrSlug);
    if (!row) return { status: 404, payload: { ok: false, error: 'BOT 不存在' } };
    const ch = parseJson<Record<string, any>>(row.channels, {}).webhook || {};
    if (!ch.enabled) return { status: 403, payload: { ok: false, error: '该 BOT 的 Webhook 渠道未启用' } };
    const token = String(ch.token || '');
    const bearer = String(headers.authorization || '').replace(/^Bearer\s+/i, '');
    const queryToken = String(headers['x-bot-token'] || '');
    const sig = String(headers['x-nexus-signature'] || '');
    const rawBody = JSON.stringify(body);
    const expectedSig = token ? crypto.createHmac('sha256', token).update(rawBody).digest('hex') : '';
    const tokenOk = token && (bearer === token || queryToken === token);
    const sigOk = sig && expectedSig && crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sig.padEnd(expectedSig.length).slice(0, expectedSig.length))) && sig === expectedSig;
    if (!tokenOk && !sigOk) return { status: 401, payload: { ok: false, error: 'Webhook 鉴权失败（请提供 Bearer Token 或 x-bot-token 或 HMAC 签名）' } };
    const text = String(body.prompt || body.text || body.message || '');
    if (!text) return { status: 400, payload: { ok: false, error: '缺少 prompt/text/message 字段' } };
    try {
      const r = await this.sendMessage(row.id, text, { chatId: body.chatId ? String(body.chatId) : undefined });
      return { status: 200, payload: { ok: true, reply: r.reply, chatId: r.chatId, messageId: r.messageId } };
    } catch (e) {
      return { status: 409, payload: { ok: false, error: (e as Error).message } };
    }
  }

  private async pollTelegram(): Promise<void> {
    if (this.stopped) return;
    const bots = this.list().filter((b) => !b.paused);
    for (const b of bots) {
      const row = this.rawRow(b.id);
      if (!row) continue;
      const tg = parseJson<Record<string, any>>(row.channels, {}).telegram || {};
      if (!tg.enabled || !tg.botToken) continue;
      const apiBase = String(process.env.NEXUS_TELEGRAM_API_BASE || tg.apiBase || 'https://api.telegram.org').replace(/\/+$/, '');
      const offset = this.tgOffsets.get(b.id) || 0;
      try {
        const res = await fetch(`${apiBase}/bot${tg.botToken}/getUpdates?timeout=0&offset=${offset + 1}`, { signal: AbortSignal.timeout(8000) });
        const json = (await res.json()) as { ok: boolean; result?: any[] };
        if (!json.ok || !Array.isArray(json.result)) continue;
        for (const upd of json.result) {
          this.tgOffsets.set(b.id, Number(upd.update_id) || offset);
          const chatId = String(upd.message?.chat?.id ?? '');
          const text = String(upd.message?.text || '').trim();
          if (!chatId || !text || text.startsWith('/start')) continue;
          const allow: string[] = Array.isArray(tg.allowedChatIds) ? tg.allowedChatIds.map(String).filter(Boolean) : [];
          if (allow.length && !allow.includes(chatId)) continue;
          try {
            const r = await this.sendMessage(b.id, text, { chatId: `tg_${row.slug}_${chatId}` });
            await fetch(`${apiBase}/bot${tg.botToken}/sendMessage`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, text: (r.reply || '（空回复）').slice(0, 4000) }),
            });
          } catch (err) {
            await fetch(`${apiBase}/bot${tg.botToken}/sendMessage`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, text: `执行出错：${(err as Error).message.slice(0, 500)}` }),
            }).catch(() => undefined);
          }
        }
      } catch { /* 网络异常下一轮重试 */ }
    }
  }
}
