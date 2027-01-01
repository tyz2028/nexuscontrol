import crypto from 'node:crypto';
import { AppConfig } from './config.js';
import { HttpError } from './http.js';

/** 令牌桶限流：按 IP + 分组计数（ADR-005） */
const GROUP_LIMITS: Record<string, { limit: number; windowMs: number }> = {
  public: { limit: 60, windowMs: 60_000 },
  auth: { limit: 20, windowMs: 60_000 },
  api: { limit: 600, windowMs: 60_000 },
  webhook: { limit: 120, windowMs: 60_000 },
};

export class Ingress {
  private buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly cfg: AppConfig) {}

  /** 解析客户端 IP：仅当 NEXUS_TRUST_PROXY >= 1 时才信任 X-Forwarded-For 的最后一跳 */
  clientIp(req: { socket: { remoteAddress?: string }; headers: Record<string, unknown> }): string {
    const remote = req.socket.remoteAddress ?? 'unknown';
    if (this.cfg.trustProxy > 0) {
      const xff = req.headers['x-forwarded-for'];
      const raw = Array.isArray(xff) ? xff.join(',') : (xff as string | undefined);
      if (raw) {
        const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
        const idx = Math.max(0, parts.length - this.cfg.trustProxy);
        return parts[idx] ?? remote;
      }
    }
    return remote;
  }

  /** 限流检查；超限抛 429 */
  checkRate(ip: string, group: string, now = Date.now()): void {
    const base = GROUP_LIMITS[group] ?? GROUP_LIMITS.api;
    const cfg =
      group === 'api'
        ? { ...base, limit: this.cfg.rateApiPerMin || base.limit }
        : group === 'auth'
          ? { ...base, limit: this.cfg.rateAuthPerMin || base.limit }
          : group === 'public'
            ? { ...base, limit: this.cfg.ratePublicPerMin || base.limit }
            : base;
    const key = `${group}:${ip}`;
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + cfg.windowMs };
      this.buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > cfg.limit) {
      const retry = Math.ceil((b.resetAt - now) / 1000);
      throw new HttpError(429, 'RATE_LIMITED', `请求过于频繁，请 ${retry} 秒后重试`, { retryAfter: retry });
    }
    // 清理过期桶，避免内存增长
    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
    }
  }

  /** 写请求 Origin/CSRF 校验：Cookie 认证 + 跨站 Origin 拒绝 */
  checkOrigin(req: { headers: Record<string, unknown>; method?: string }, usingCookie: boolean): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
    const origin = req.headers.origin as string | undefined;
    const host = req.headers.host as string | undefined;
    if (origin && host) {
      try {
        const o = new URL(origin);
        if (o.host !== host) throw new HttpError(403, 'ORIGIN_MISMATCH', '跨站请求被拒绝（Origin 不匹配）');
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(403, 'ORIGIN_MISMATCH', 'Origin 非法');
      }
    }
    if (usingCookie) {
      const csrf = req.headers['x-nexus-csrf'];
      if (csrf !== '1') throw new HttpError(403, 'CSRF_REQUIRED', '缺少 X-Nexus-CSRF 头');
    }
  }

  /** webhook 签名校验：HMAC-SHA256(ts + '.' + rawBody)，时间戳窗口 ±5 分钟 */
  verifyWebhookSignature(secret: string, rawBody: Buffer, signature: string | undefined, timestamp: string | undefined, now = Date.now()): boolean {
    if (!signature || !timestamp) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > 5 * 60_000) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
    const given = signature.replace(/^sha256=/, '');
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}
