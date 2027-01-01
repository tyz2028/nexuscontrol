import crypto from 'node:crypto';

export function nowIso(): string {
  return new Date().toISOString();
}

export function uuid(prefix = ''): string {
  const id = crypto.randomUUID();
  return prefix ? `${prefix}_${id.replace(/-/g, '')}` : id;
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function safeJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 用户时区下的日期 YYYY-MM-DD（未配置时回退服务器时区） */
export function dateInTz(tz?: string, at: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
