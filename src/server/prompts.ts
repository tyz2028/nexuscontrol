import { Db } from './db.js';
import { nowIso, uuid, dateInTz } from './util.js';

export type PromptScope = 'model' | 'account' | 'session';
export const PROMPT_SCOPES: PromptScope[] = ['model', 'account', 'session'];
export const MAX_PROMPT_BYTES = 32 * 1024;

export class PromptValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromptValidationError';
  }
}

export interface MergedPrompt {
  text: string;
  used: { scope: PromptScope; scopeId: string; chars: number }[];
  warnings: string[];
}

export interface MergeInput {
  modelId?: string;
  userId: number;
  sessionId?: string;
  variables?: { userName?: string; userGroups?: string[]; timeZone?: string; now?: Date };
}

/**
 * 系统提示词三层继承（阶段 2）：
 * 模型级（管理员锁定）→ 账户级（用户默认）→ 会话级（临时覆盖）。
 * 合并顺序 model → account → session，后层追加在后；任一层缺失跳过，格式错误跳过并给出 warning。
 */
export class PromptService {
  constructor(private readonly db: Db) {}

  validate(content: unknown): string {
    if (typeof content !== 'string') throw new PromptValidationError('提示词必须为字符串');
    if (Buffer.byteLength(content, 'utf8') > MAX_PROMPT_BYTES) throw new PromptValidationError('提示词超过 32KB 上限');
    if (content.includes('\u0000')) throw new PromptValidationError('提示词包含非法控制字符');
    return content;
  }

  async setLayer(scope: PromptScope, scopeId: string, content: string): Promise<void> {
    const valid = this.validate(content);
    const now = nowIso();
    await this.db.write((d) =>
      d
        .prepare(
          `INSERT INTO prompt_layers (id, scope, scope_id, content, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope, scope_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
        )
        .run(uuid('prompt'), scope, scopeId, valid, now),
    );
  }

  async deleteLayer(scope: PromptScope, scopeId: string): Promise<void> {
    await this.db.write((d) => d.prepare('DELETE FROM prompt_layers WHERE scope = ? AND scope_id = ?').run(scope, scopeId));
  }

  layers(): { scope: string; scope_id: string; content: string; updated_at: string }[] {
    return this.db.read((d) => d.prepare('SELECT scope, scope_id, content, updated_at FROM prompt_layers ORDER BY scope, scope_id').all() as {
      scope: string;
      scope_id: string;
      content: string;
      updated_at: string;
    }[]);
  }

  /** 读取并清洗单层：损坏内容不抛错，跳过并记录 warning */
  private readLayer(scope: PromptScope, scopeId: string | undefined): { content?: string; warning?: string } {
    if (scopeId === undefined || scopeId === null || scopeId === '') return {};
    const row = this.db.read((d) => d.prepare('SELECT content FROM prompt_layers WHERE scope = ? AND scope_id = ?').get(scope, String(scopeId)) as { content: string } | undefined);
    if (!row) return {};
    const content = row.content;
    if (typeof content !== 'string' || content.includes('\u0000')) {
      return { warning: `${scope} 层提示词格式损坏，已跳过` };
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_PROMPT_BYTES) {
      return { warning: `${scope} 层提示词超过 32KB，已跳过` };
    }
    return { content };
  }

  /** 合并三层并替换变量 */
  merge(input: MergeInput): MergedPrompt {
    const used: MergedPrompt['used'] = [];
    const warnings: string[] = [];
    const parts: string[] = [];

    const ordered: { scope: PromptScope; scopeId?: string }[] = [
      { scope: 'model', scopeId: input.modelId },
      { scope: 'account', scopeId: String(input.userId) },
      { scope: 'session', scopeId: input.sessionId },
    ];

    for (const layer of ordered) {
      const { content, warning } = this.readLayer(layer.scope, layer.scopeId);
      if (warning) warnings.push(warning);
      if (content && content.trim()) {
        parts.push(content.trim());
        used.push({ scope: layer.scope, scopeId: String(layer.scopeId), chars: content.length });
      }
    }

    const tz = input.variables?.timeZone;
    const now = input.variables?.now ?? new Date();
    const vars: Record<string, string> = {
      '{{CURRENT_DATE}}': dateInTz(tz, now),
      '{{USER_NAME}}': input.variables?.userName ?? 'admin',
      '{{USER_GROUPS}}': (input.variables?.userGroups ?? []).join(', '),
    };
    let text = parts.join('\n\n');
    for (const [k, v] of Object.entries(vars)) text = text.split(k).join(v);

    return { text, used, warnings };
  }
}
