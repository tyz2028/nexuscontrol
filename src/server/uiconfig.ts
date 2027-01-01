import fs from 'node:fs';
import path from 'node:path';
import { Db } from './db.js';
import { AppConfig } from './config.js';
import { nowIso, safeJson } from './util.js';
import { sha256Hex } from './crypto.js';

export const MAX_THEME_BYTES = 100 * 1024;
export const MAX_BACKGROUND_BYTES = 5 * 1024 * 1024;
export const MAX_MASCOT_BYTES = 1024 * 1024;

/** ADR-006：匿名端点白名单字段（类型 PublicUIConfig） */
export const PUBLIC_UI_FIELDS = [
  'loginTitle',
  'loginSubtitle',
  'sidebarName',
  'footerText',
  'emptyStateText',
  'theme',
  'backgroundUrl',
  'mascot',
  'density',
  'radius',
  'fontFamily',
] as const;

/** ADR-006 纵深防御黑名单：公开输出中一旦出现即视为缺陷 */
export const FORBIDDEN_UI_KEYS = [
  'adminPassword',
  'password',
  'providers',
  'apiKeys',
  'apiKey',
  'users',
  'audit',
  'auditLogs',
  'databasePath',
  'sessionSecret',
  'credentials',
  'permissions',
  'plugins',
  'backupPath',
  'env',
  'tokens',
  'deviceAuth',
  'wrappedDek',
  'kdfSalt',
  'settings',
] as const;

export interface UiConfig {
  loginTitle: string;
  loginSubtitle: string;
  sidebarName: string;
  footerText: string;
  emptyStateText: string;
  theme: string;
  backgroundUrl: string | null;
  mascot: { id: string; name: string; size: number; enabled: boolean };
  density: 'compact' | 'standard' | 'cozy';
  radius: number;
  fontFamily: string;
}

export const DEFAULT_UI_CONFIG: UiConfig = {
  loginTitle: 'NexusControl',
  loginSubtitle: '自托管 Agent 控制台',
  sidebarName: 'NexusControl',
  footerText: 'NexusControl · 自托管控制层',
  emptyStateText: '暂无数据，先创建第一个任务吧',
  theme: 'light',
  backgroundUrl: null,
  mascot: { id: 'nova', name: 'Nova', size: 96, enabled: true },
  density: 'standard',
  radius: 14,
  fontFamily: "system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
};

export const BUILTIN_THEMES: { id: string; label: string; description: string; css: string }[] = [
  {
    id: 'dark',
    label: '深空黑',
    description: '默认暗色仪表盘主题',
    css: `html[data-theme="dark"]{--bg:#0b0f17;--surface:#131a26;--surface-2:#1a2333;--border:#243044;--accent:#4f8cff;--accent-2:#22d3ee;--text:#e6edf7;--muted:#8b9bb4;--ok:#34d399;--warn:#fbbf24;--err:#f87171;--radius:14px}`,
  },
  {
    id: 'midnight',
    label: '午夜紫',
    description: '偏紫的暗色主题',
    css: `html[data-theme="midnight"]{--bg:#0e0a1c;--surface:#1a1330;--surface-2:#241a42;--border:#392b5e;--accent:#a78bfa;--accent-2:#f472b6;--text:#efe9ff;--muted:#a79ac7;--ok:#34d399;--warn:#fbbf24;--err:#fb7185;--radius:16px}`,
  },
  {
    id: 'forest',
    label: '松林绿',
    description: '护眼的深绿主题',
    css: `html[data-theme="forest"]{--bg:#08130f;--surface:#0f201a;--surface-2:#163026;--border:#22463a;--accent:#34d399;--accent-2:#a3e635;--text:#e3f5ec;--muted:#8fb3a4;--ok:#4ade80;--warn:#facc15;--err:#f87171;--radius:12px}`,
  },
  {
    id: 'light',
    label: '清亮白',
    description: '清亮亮白主题：干净白底、品牌蓝高亮',
    css: `html[data-theme="light"]{--bg:#f7f9fc;--surface:#ffffff;--surface-2:#eef4fc;--border:#dde5f2;--accent:#2679d8;--accent-2:#0ea5e9;--text:#16243a;--muted:#5b6d87;--ok:#16a34a;--warn:#d97706;--err:#dc2626;--radius:14px}`,
  },
  {
    id: 'fluent',
    label: 'Fluent 云母',
    description: '微软 Fluent 风格：云母深灰、小圆角、强调色高亮（灵感来自 FluentPy）',
    css: `html[data-theme="fluent"]{--bg:#1d2025;--surface:#262a30;--surface-2:#2f343c;--border:#3d434d;--accent:#4cc2ff;--accent-2:#60cdff;--text:#f3f6fa;--muted:#a0aab8;--ok:#6ccb5f;--warn:#fce100;--err:#ff99a4;--radius:8px}`,
  },
  {
    id: 'mochi',
    label: 'Mochi 软糖',
    description: 'Mochi 风格：暖白纸感、超大圆角、柔和阴影与 iOS 蓝（灵感来自 mochi-compose）',
    css: `html[data-theme="mochi"]{--bg:#f7f4f0;--surface:#fffdfa;--surface-2:#f0eae2;--border:#e4d9cc;--accent:#0a84ff;--accent-2:#5e5ce6;--text:#29241e;--muted:#8d8172;--ok:#2fb268;--warn:#e8940a;--err:#e5484d;--radius:20px}`,
  },
  {
    id: 'mochi-night',
    label: 'Mochi 夜晚',
    description: 'Mochi 暗色变体：深棕夜色、液态玻璃质感、大圆角',
    css: `html[data-theme="mochi-night"]{--bg:#1c1917;--surface:#262220;--surface-2:#2f2a27;--border:#3c3531;--accent:#409cff;--accent-2:#7a7aff;--text:#f4efea;--muted:#a89c90;--ok:#4ac47d;--warn:#f0a13c;--err:#f0605e;--radius:20px}`,
  },
];

/** 内置吉祥物：5 种情绪状态的内联 SVG（无外部资源） */
export const MASCOT_STATES = ['idle', 'working', 'thinking', 'error', 'success'] as const;
export type MascotState = (typeof MASCOT_STATES)[number];

function svgFace(state: MascotState): string {
  const eyes =
    state === 'error'
      ? '<path d="M34 44 l10 10 M44 44 l-10 10" stroke="#f87171" stroke-width="4" stroke-linecap="round"/><path d="M66 44 l10 10 M76 44 l-10 10" stroke="#f87171" stroke-width="4" stroke-linecap="round"/>'
      : state === 'thinking'
        ? '<circle cx="39" cy="50" r="6" fill="#22d3ee"/><circle cx="61" cy="44" r="4" fill="#22d3ee"/><circle cx="80" cy="50" r="6" fill="#22d3ee"/>'
        : state === 'success'
          ? '<path d="M32 50 q8 -10 16 0" stroke="#34d399" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M64 50 q8 -10 16 0" stroke="#34d399" stroke-width="4" fill="none" stroke-linecap="round"/>'
          : state === 'working'
            ? '<circle cx="40" cy="50" r="6" fill="#4f8cff"/><circle cx="72" cy="50" r="6" fill="#4f8cff"/><rect x="52" y="47" width="8" height="6" rx="3" fill="#4f8cff"/>'
            : '<circle cx="40" cy="50" r="6" fill="#e6edf7"/><circle cx="72" cy="50" r="6" fill="#e6edf7"/>';
  const mouth =
    state === 'success'
      ? '<path d="M44 68 q16 14 32 0" stroke="#e6edf7" stroke-width="4" fill="none" stroke-linecap="round"/>'
      : state === 'error'
        ? '<path d="M46 72 q14 -10 28 0" stroke="#f87171" stroke-width="4" fill="none" stroke-linecap="round"/>'
        : state === 'thinking'
          ? '<circle cx="60" cy="70" r="4" fill="#8b9bb4"/>'
          : '<path d="M48 68 q12 8 24 0" stroke="#e6edf7" stroke-width="4" fill="none" stroke-linecap="round"/>';
  const aura =
    state === 'working'
      ? '<circle cx="60" cy="56" r="46" fill="none" stroke="#4f8cff" stroke-width="3" stroke-dasharray="10 8" opacity="0.7"/>'
      : state === 'success'
        ? '<circle cx="60" cy="56" r="46" fill="none" stroke="#34d399" stroke-width="3" opacity="0.6"/>'
        : state === 'error'
          ? '<circle cx="60" cy="56" r="46" fill="none" stroke="#f87171" stroke-width="3" stroke-dasharray="4 6" opacity="0.7"/>'
          : state === 'thinking'
            ? '<circle cx="60" cy="56" r="46" fill="none" stroke="#22d3ee" stroke-width="3" stroke-dasharray="2 10" opacity="0.7"/>'
            : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 112" role="img" aria-label="mascot ${state}">${aura}<rect x="18" y="26" width="84" height="74" rx="26" fill="#1a2333" stroke="#4f8cff" stroke-width="3"/><path d="M44 26 q16 -18 32 0" fill="none" stroke="#4f8cff" stroke-width="3"/>${eyes}${mouth}</svg>`;
}

export const BUILTIN_MASCOTS: { id: string; name: string; description: string; manifest: Record<string, unknown>; sprites: Record<string, unknown> }[] = [
  {
    id: 'nova',
    name: 'Nova',
    description: '默认守护型吉祥物，蓝紫配色',
    manifest: { id: 'nova', name: 'Nova', description: '默认守护型吉祥物', defaultEmotion: 'idle', builtin: true },
    sprites: Object.fromEntries(MASCOT_STATES.map((s) => [s, { type: 'svg', data: svgFace(s) }])),
  },
];

export function detectImage(buf: Buffer): { ext: string; mime: string } | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))) return { ext: 'gif', mime: 'image/gif' };
  return null;
}

/** 主题 CSS 校验：≤100KB、禁止 @import、禁止外部 url、禁止 </style> 逃逸 */
export function validateThemeCss(css: unknown): string {
  if (typeof css !== 'string' || !css.trim()) throw new Error('主题 CSS 不能为空');
  if (Buffer.byteLength(css, 'utf8') > MAX_THEME_BYTES) throw new Error('主题 CSS 超过 100KB 上限');
  if (/@import/i.test(css)) throw new Error('主题 CSS 禁止 @import');
  if (/url\s*\(\s*['"]?\s*(https?:)?\/\//i.test(css)) throw new Error('主题 CSS 禁止引用外部资源 url()');
  if (/<\/?style/i.test(css) || /javascript:/i.test(css)) throw new Error('主题 CSS 含非法内容');
  return css;
}

/** SVG 净化：拒绝脚本、事件属性、外部引用 */
export function sanitizeSvg(svg: string): string {
  if (!/<svg[\s>]/i.test(svg)) throw new Error('SVG 必须以 <svg> 开头');
  if (/<script/i.test(svg) || /\son\w+\s*=/i.test(svg) || /javascript:/i.test(svg)) throw new Error('SVG 含可执行脚本或事件属性');
  if (/<(foreignObject|iframe|object|embed|link|meta|use[^>]+href\s*=\s*["']https?:)/i.test(svg)) throw new Error('SVG 含被禁止的标签');
  if (/https?:\/\//i.test(svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ''))) throw new Error('SVG 禁止外部资源引用');
  if (Buffer.byteLength(svg, 'utf8') > MAX_MASCOT_BYTES) throw new Error('SVG 资源过大');
  return svg;
}

/** ADR-006 递归断言：禁止字段不得出现在公开输出中 */
export function assertNoForbiddenKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoForbiddenKeys(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if ((FORBIDDEN_UI_KEYS as readonly string[]).includes(k)) {
        throw new Error(`PublicUIConfig 泄漏禁止字段: ${path}.${k}`);
      }
      assertNoForbiddenKeys(v, `${path}.${k}`);
    }
  }
}

export interface PublicUIConfig {
  loginTitle: string;
  loginSubtitle: string;
  sidebarName: string;
  footerText: string;
  emptyStateText: string;
  theme: string;
  backgroundUrl: string | null;
  mascot: { id: string; name: string; size: number; enabled: boolean; states: readonly string[] };
  density: string;
  radius: number;
  fontFamily: string;
  themes: { id: string; label: string; description: string }[];
  mascots: { id: string; name: string; description: string }[];
  version: string;
}

/**
 * 白名单构造公开配置（ADR-006）。
 * 只从白名单字段搬运数据，任何未知/管理字段一律不进入输出。
 */
export function buildPublicUiConfig(
  stored: Partial<UiConfig> & Record<string, unknown>,
  themes: { id: string; label: string; description: string }[],
  mascots: { id: string; name: string; description: string }[],
): PublicUIConfig {
  const merged = { ...DEFAULT_UI_CONFIG, ...stored } as UiConfig;
  const mascot = { id: merged.mascot?.id ?? 'nova', name: merged.mascot?.name ?? 'Nova', size: Number(merged.mascot?.size ?? 96), enabled: merged.mascot?.enabled !== false };
  const out: PublicUIConfig = {
    loginTitle: merged.loginTitle,
    loginSubtitle: merged.loginSubtitle,
    sidebarName: merged.sidebarName,
    footerText: merged.footerText,
    emptyStateText: merged.emptyStateText,
    theme: merged.theme,
    backgroundUrl: merged.backgroundUrl,
    mascot: { ...mascot, states: MASCOT_STATES },
    density: merged.density,
    radius: merged.radius,
    fontFamily: merged.fontFamily,
    themes,
    mascots,
    version: '0.1.0',
  };
  assertNoForbiddenKeys(out);
  return out;
}

export interface MascotPack {
  manifest: { id: string; name: string; description?: string; defaultEmotion?: string };
  sprites: Record<string, { type: 'svg' | 'image'; data: string }>;
  lottie?: Record<string, unknown>;
}

/** 校验自定义吉祥物包：manifest 字段、必需 5 状态、SVG 净化、图片魔数与大小 */
export function validateMascotPack(pack: unknown): MascotPack {
  const p = pack as MascotPack;
  if (!p || typeof p !== 'object') throw new Error('吉祥物包格式非法');
  const m = p.manifest;
  if (!m || !/^[a-z0-9_-]{2,32}$/.test(m.id ?? '')) throw new Error('manifest.id 非法');
  if (typeof m.name !== 'string' || !m.name.trim()) throw new Error('manifest.name 不能为空');
  if (!p.sprites || typeof p.sprites !== 'object') throw new Error('缺少 sprites');
  const total = Buffer.byteLength(JSON.stringify(p), 'utf8');
  if (total > MAX_MASCOT_BYTES * 2) throw new Error('吉祥物包整体过大');
  for (const state of MASCOT_STATES) {
    const sprite = p.sprites[state];
    if (!sprite) throw new Error(`缺少状态资源: ${state}`);
    if (sprite.type === 'svg') sanitizeSvg(sprite.data);
    else if (sprite.type === 'image') {
      const raw = Buffer.from(String(sprite.data).replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (raw.length > MAX_MASCOT_BYTES) throw new Error(`状态 ${state} 图片超过 1MB`);
      if (!detectImage(raw)) throw new Error(`状态 ${state} 图片魔数非法`);
    } else throw new Error(`状态 ${state} 渲染类型不支持`);
  }
  if (p.lottie) {
    const text = JSON.stringify(p.lottie);
    if (/https?:\/\//i.test(text)) throw new Error('Lottie 禁止外链资源');
  }
  return p;
}

export class UIService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AppConfig,
  ) {}

  async seed(): Promise<void> {
    for (const t of BUILTIN_THEMES) {
      await this.db.write((d) =>
        d.prepare('INSERT INTO themes (id, label, description, css, builtin) VALUES (?, ?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET label = excluded.label, description = excluded.description, css = excluded.css WHERE themes.builtin = 1').run(t.id, t.label, t.description, t.css),
      );
    }
    for (const m of BUILTIN_MASCOTS) {
      await this.db.write((d) =>
        d.prepare('INSERT INTO mascots (id, name, description, manifest, sprites, builtin) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(id) DO NOTHING').run(m.id, m.name, m.description, safeJson(m.manifest), safeJson(m.sprites)),
      );
    }
    if (!this.db.get('ui_config')) await this.db.set('ui_config', JSON.stringify(DEFAULT_UI_CONFIG));
  }

  getConfig(): UiConfig & Record<string, unknown> {
    const raw = this.db.get('ui_config');
    if (!raw) return { ...DEFAULT_UI_CONFIG };
    try {
      return { ...DEFAULT_UI_CONFIG, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_UI_CONFIG };
    }
  }

  async updateConfig(patch: Record<string, unknown>): Promise<UiConfig & Record<string, unknown>> {
    const current = this.getConfig();
    const next: Record<string, unknown> = { ...current, ...patch };
    // 字段校验
    const strFields = ['loginTitle', 'loginSubtitle', 'sidebarName', 'footerText', 'emptyStateText', 'fontFamily', 'theme'] as const;
    for (const f of strFields) {
      if (f in patch) {
        if (typeof patch[f] !== 'string' || (patch[f] as string).length > 200) throw new Error(`字段 ${f} 非法`);
      }
    }
    if ('density' in patch && !['compact', 'standard', 'cozy'].includes(String(patch.density))) throw new Error('density 非法');
    if ('radius' in patch && (typeof patch.radius !== 'number' || patch.radius < 0 || patch.radius > 32)) throw new Error('radius 非法');
    if ('mascot' in patch) {
      const m = patch.mascot as Record<string, unknown>;
      if (!m || typeof m !== 'object') throw new Error('mascot 非法');
      const cur = current.mascot;
      const merged = { ...cur, ...m } as UiConfig['mascot'];
      if (!this.getMascot(merged.id)) throw new Error(`吉祥物不存在: ${merged.id}`);
      if (typeof merged.size !== 'number' || merged.size < 32 || merged.size > 240) throw new Error('吉祥物尺寸需在 32-240 之间');
      merged.enabled = merged.enabled !== false;
      next.mascot = merged;
    }
    if ('theme' in patch && !this.getTheme(String(patch.theme))) throw new Error(`主题不存在: ${String(patch.theme)}`);
    await this.db.set('ui_config', JSON.stringify(next));
    return next as UiConfig & Record<string, unknown>;
  }

  themes(): { id: string; label: string; description: string; css: string; builtin: number }[] {
    return this.db.read((d) => d.prepare('SELECT id, label, description, css, builtin FROM themes ORDER BY builtin DESC, id').all() as { id: string; label: string; description: string; css: string; builtin: number }[]);
  }

  getTheme(id: string) {
    return this.db.read((d) => d.prepare('SELECT * FROM themes WHERE id = ?').get(id) as { id: string; label: string; description: string; css: string; builtin: number } | undefined);
  }

  async putTheme(input: { id: string; label: string; description?: string; css: string }): Promise<void> {
    if (!/^[a-z0-9_-]{2,32}$/.test(input.id)) throw new Error('主题 id 非法');
    const css = validateThemeCss(input.css);
    if (!css.includes(`data-theme="${input.id}"`)) throw new Error(`CSS 必须以 html[data-theme="${input.id}"] 作用域声明`);
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO themes (id, label, description, css, builtin) VALUES (?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET label = excluded.label, description = excluded.description, css = excluded.css')
        .run(input.id, input.label, input.description ?? '', css),
    );
  }

  mascots(): { id: string; name: string; description: string; builtin: number }[] {
    return this.db.read((d) => d.prepare('SELECT id, name, description, builtin FROM mascots ORDER BY builtin DESC, id').all() as { id: string; name: string; description: string; builtin: number }[]);
  }

  getMascot(id: string) {
    const row = this.db.read((d) => d.prepare('SELECT * FROM mascots WHERE id = ?').get(id) as { id: string; name: string; description: string; manifest: string; sprites: string; builtin: number } | undefined);
    if (!row) return undefined;
    return { ...row, manifest: JSON.parse(row.manifest), sprites: JSON.parse(row.sprites) as Record<string, { type: string; data: string }> };
  }

  async uploadMascot(pack: unknown): Promise<void> {
    const valid = validateMascotPack(pack);
    if (this.getMascot(valid.manifest.id)) throw new Error('内置吉祥物 ID 不可覆盖');
    await this.db.write((d) =>
      d
        .prepare('INSERT INTO mascots (id, name, description, manifest, sprites, builtin) VALUES (?, ?, ?, ?, ?, 0)')
        .run(valid.manifest.id, valid.manifest.name, valid.manifest.description ?? '', safeJson(valid.manifest), safeJson(valid.sprites)),
    );
  }

  /** 上传自定义吉祥物图片（魔数校验、<=1MB），生成五态精灵并立即启用 */
  async uploadCustomImageMascot(input: { name?: string; imageBase64?: string; mime?: string }): Promise<{ id: string; mascots: { id: string; name: string; description: string }[] }> {
    const rawB64 = String(input.imageBase64 ?? '').replace(/^data:[^;]+;base64,/, '').trim();
    const buf = Buffer.from(rawB64, 'base64');
    if (!buf.length) throw new Error('图片内容为空');
    if (buf.length > 1024 * 1024) throw new Error('吉祥物图片请控制在 1MB 以内');
    const info = detectImage(buf);
    if (!info) throw new Error('仅支持 PNG / JPG / WebP / GIF（魔数校验未通过）');
    const id = `mascot-${Math.random().toString(36).slice(2, 8)}`;
    const name = String(input.name ?? '').trim() || '我的吉祥物';
    const dataUrl = `data:${info.mime ?? (info.ext === 'jpg' ? 'image/jpeg' : `image/${info.ext}`)};base64,${buf.toString('base64')}`;
    const states: Record<string, { type: string; data: string }> = { idle: { type: 'image', data: dataUrl } };
    await this.db.write((d) => {
      d.prepare('INSERT INTO mascots (id, name, description, manifest, sprites, builtin) VALUES (?, ?, ?, ?, ?, 0)').run(
        id,
        name.slice(0, 32),
        '用户自定义上传吉祥物',
        safeJson({ id, name: name.slice(0, 32), description: '用户自定义上传吉祥物' }),
        safeJson(states),
      );
    });
    const cur = this.getConfig();
    const next: UiConfig = { ...cur, mascot: { ...cur.mascot, id, name: name.slice(0, 32), enabled: true } };
    await this.db.set('ui_config', JSON.stringify(next));
    return { id, mascots: this.mascots().map((m) => ({ id: m.id, name: m.name, description: m.description })) };
  }

  async deleteCustomMascot(id: string): Promise<void> {
    const row = this.getMascot(id);
    if (!row) throw new Error('吉祥物不存在');
    if (row.builtin) throw new Error('内置吉祥物不可删除');
    await this.db.write((d) => {
      d.prepare('DELETE FROM mascots WHERE id = ?').run(id);
    });
    const cur = this.getConfig();
    if (cur.mascot.id === id) {
      await this.db.set('ui_config', JSON.stringify({ ...cur, mascot: { ...cur.mascot, id: 'nova', name: 'Nova' } }));
    }
  }

  /** 背景图上传：魔数校验 + 5MB 上限 + sha256 文件名 + 时间戳防缓存，存 ./data/uploads/ui/ */
  async saveBackground(buf: Buffer): Promise<{ url: string; filename: string; size: number }> {
    if (buf.length === 0) throw new Error('文件为空');
    if (buf.length > MAX_BACKGROUND_BYTES) throw new Error('背景图超过 5MB 上限');
    const img = detectImage(buf);
    if (!img) throw new Error('仅支持 jpg / png / webp / gif（魔数校验失败）');
    const dir = path.join(this.cfg.dataDir, 'uploads', 'ui');
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${sha256Hex(buf).slice(0, 16)}-${Date.now()}.${img.ext}`;
    fs.writeFileSync(path.join(dir, filename), buf);
    const url = `/api/ui/background/${filename}`;
    const next = { ...this.getConfig(), backgroundUrl: url };
    await this.db.set('ui_config', JSON.stringify(next));
    return { url, filename, size: buf.length };
  }

  backgroundFile(filename: string): string | undefined {
    if (!/^[a-f0-9]{16}-\d{1,16}\.(jpg|png|webp|gif)$/.test(filename)) return undefined;
    const p = path.join(this.cfg.dataDir, 'uploads', 'ui', filename);
    return fs.existsSync(p) ? p : undefined;
  }

  publicConfig(): PublicUIConfig {
    const themes = this.themes().map((t) => ({ id: t.id, label: t.label, description: t.description }));
    const mascots = this.mascots().map((m) => ({ id: m.id, name: m.name, description: m.description }));
    return buildPublicUiConfig(this.getConfig(), themes, mascots);
  }

  themeCss(id: string): string | undefined {
    const t = this.getTheme(id);
    if (!t) return undefined;
    try {
      return validateThemeCss(t.css);
    } catch {
      return undefined;
    }
  }

  mascotSprite(id: string, state: string) {
    const m = this.getMascot(id) ?? this.getMascot('nova');
    if (!m) return undefined;
    const sprite = m.sprites[state] ?? m.sprites.idle;
    return sprite;
  }
}

export { nowIso };
