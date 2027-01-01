import { AppConfig } from './config.js';
import { Faults } from './fault.js';

export interface TranslateRequest {
  text: string;
  targetLang?: string;
  sourceLang?: string;
  /** normal: 单次翻译；back: 回译校验模式 */
  mode?: 'normal' | 'back';
}

export interface TranslateResult {
  ok: boolean;
  original: string;
  translated?: string;
  backTranslation?: string;
  targetLang: string;
  provider: string;
  error?: string;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * 翻译服务（阶段 2）：自托管 LibreTranslate 兼容 API。
 * 降级原则：任何失败只返回原文 + 明确原因/提示，绝不返回半成品译文。
 */
export class TranslationService {
  private fetchImpl: FetchLike;

  constructor(
    private readonly cfg: AppConfig,
    private readonly faults: Faults,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async callBackend(text: string, source: string, target: string): Promise<string> {
    if (!this.cfg.translateBackend) throw new Error('未配置翻译后端（NEXUS_TRANSLATE_BACKEND）');
    const url = `${this.cfg.translateBackend.replace(/\/$/, '')}/translate`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: text, source, target, format: 'text' }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      throw new Error(`翻译后端不可达: ${(err as Error).message}`);
    }
    if (!res.ok) throw new Error(`翻译后端返回 HTTP ${res.status}`);
    const data = (await res.json()) as { translatedText?: unknown };
    if (typeof data.translatedText !== 'string' || data.translatedText.trim() === '') {
      throw new Error('翻译后端返回空结果');
    }
    return data.translatedText;
  }

  async translate(req: TranslateRequest): Promise<TranslateResult> {
    const original = typeof req.text === 'string' ? req.text : '';
    const targetLang = req.targetLang || 'zh';
    const base = { original, targetLang, provider: this.cfg.translateBackend ?? 'unconfigured' };

    if (!original.trim()) {
      return { ok: false, ...base, error: '原文为空，无需翻译' };
    }
    if (this.faults.has('translate_down')) {
      return { ok: false, ...base, error: '翻译服务暂时不可用（已显示原文），请稍后重试' };
    }
    if (!this.cfg.translateBackend) {
      return { ok: false, ...base, error: '未配置翻译后端，已显示原文' };
    }

    try {
      const translated = await this.callBackend(original, req.sourceLang || 'auto', targetLang);
      if (!translated.trim()) throw new Error('翻译结果为空');
      if (req.mode === 'back') {
        // 回译：成功则附带回译文本；失败只返回原文 + 提示，避免半成品
        try {
          const backTranslation = await this.callBackend(translated, targetLang, req.sourceLang || 'en');
          if (!backTranslation.trim()) throw new Error('回译结果为空');
          return { ok: true, ...base, translated, backTranslation };
        } catch (err) {
          return { ok: false, ...base, error: `回译失败，已显示原文：${(err as Error).message}` };
        }
      }
      return { ok: true, ...base, translated };
    } catch (err) {
      return { ok: false, ...base, error: `翻译失败，已显示原文：${(err as Error).message}` };
    }
  }
}
