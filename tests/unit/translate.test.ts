import { describe, it, expect } from 'vitest';
import { TranslationService } from '../../src/server/translate.js';
import { Faults } from '../../src/server/fault.js';

const mkCfg = (backend?: string) => ({ translateBackend: backend, faults: new Set<string>() }) as any;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('阶段 2：翻译与降级', () => {
  it('未配置翻译后端时返回原文并提示，不返回译文', async () => {
    const svc = new TranslationService(mkCfg(undefined), new Faults(mkCfg(undefined)));
    const res = await svc.translate({ text: 'Hello world' });
    expect(res.ok).toBe(false);
    expect(res.translated).toBeUndefined();
    expect(res.original).toBe('Hello world');
    expect(res.error).toContain('未配置');
  });

  it('故障注入 translate_down：返回原文与提示', async () => {
    const cfg = mkCfg('http://translate.local');
    const faults = new Faults({ faults: new Set(['translate_down']) } as any);
    const svc = new TranslationService(cfg, faults, async () => jsonResponse({ translatedText: '你好' }));
    const res = await svc.translate({ text: 'Hello' });
    expect(res.ok).toBe(false);
    expect(res.translated).toBeUndefined();
    expect(res.error).toContain('翻译服务暂时不可用');
  });

  it('正常翻译成功返回译文', async () => {
    const cfg = mkCfg('http://translate.local');
    const svc = new TranslationService(cfg, new Faults(cfg), async (url, init) => {
      expect(String(url)).toBe('http://translate.local/translate');
      const body = JSON.parse(String(init?.body));
      expect(body.target).toBe('zh');
      return jsonResponse({ translatedText: '你好，世界' });
    });
    const res = await svc.translate({ text: 'Hello, world', targetLang: 'zh' });
    expect(res.ok).toBe(true);
    expect(res.translated).toBe('你好，世界');
  });

  it('后端返回 500 或空结果时降级为原文', async () => {
    const cfg = mkCfg('http://translate.local');
    const svc500 = new TranslationService(cfg, new Faults(cfg), async () => jsonResponse({}, 500));
    const r1 = await svc500.translate({ text: 'Hello' });
    expect(r1.ok).toBe(false);
    expect(r1.translated).toBeUndefined();
    expect(r1.error).toContain('HTTP 500');

    const svcEmpty = new TranslationService(cfg, new Faults(cfg), async () => jsonResponse({ translatedText: '  ' }));
    const r2 = await svcEmpty.translate({ text: 'Hello' });
    expect(r2.ok).toBe(false);
    expect(r2.translated).toBeUndefined();
    expect(r2.error).toContain('空结果');
  });

  it('回译模式成功时同时返回译文与回译', async () => {
    const cfg = mkCfg('http://translate.local');
    const svc = new TranslationService(cfg, new Faults(cfg), async (url, init) => {
      const body = JSON.parse(String(init?.body));
      return jsonResponse({ translatedText: body.target === 'zh' ? '你好' : 'Hello' });
    });
    const res = await svc.translate({ text: 'Hello', targetLang: 'zh', sourceLang: 'en', mode: 'back' });
    expect(res.ok).toBe(true);
    expect(res.translated).toBe('你好');
    expect(res.backTranslation).toBe('Hello');
  });

  it('回译模式第二步失败时只显示原文 + 提示，不显示半成品译文', async () => {
    const cfg = mkCfg('http://translate.local');
    let call = 0;
    const svc = new TranslationService(cfg, new Faults(cfg), async () => {
      call++;
      if (call === 1) return jsonResponse({ translatedText: '你好' });
      return jsonResponse({}, 503);
    });
    const res = await svc.translate({ text: 'Hello', targetLang: 'zh', sourceLang: 'en', mode: 'back' });
    expect(res.ok).toBe(false);
    expect(res.translated).toBeUndefined();
    expect(res.backTranslation).toBeUndefined();
    expect(res.original).toBe('Hello');
    expect(res.error).toContain('回译失败');
  });

  it('后端不可达时降级为原文', async () => {
    const cfg = mkCfg('http://translate.local');
    const svc = new TranslationService(cfg, new Faults(cfg), async () => {
      throw new Error('ECONNREFUSED');
    });
    const res = await svc.translate({ text: 'Hello' });
    expect(res.ok).toBe(false);
    expect(res.translated).toBeUndefined();
    expect(res.error).toContain('不可达');
  });
});
