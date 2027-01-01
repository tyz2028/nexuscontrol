import { Db } from './db.js';
import { nowIso, uuid, dateInTz } from './util.js';

export interface CheckinRow {
  id: string;
  provider: string;
  name: string;
  daily_quota: string;
  expires_at: string | null;
  auto_claim: number;
  last_claimed_at: string | null;
  status: 'auto' | 'browser' | 'unsupported';
  note: string;
}

export interface CheckinView extends CheckinRow {
  bucket: 'expired' | 'today' | 'monthly' | 'long';
  bucketLabel: string;
  claimedToday: boolean;
  claimMode: 'auto' | 'browser' | 'unsupported';
  claimReason?: string;
}

const PROVIDERS: { provider: string; name: string; daily_quota: string; ttlHours: number; auto: boolean; note: string }[] = [
  { provider: 'coze', name: '扣子 Coze', daily_quota: '500 积分/日', ttlHours: 24, auto: true, note: '官方 API 自动签到' },
  { provider: 'minimax', name: 'MiniMax', daily_quota: '1000 万 tokens/日', ttlHours: 24, auto: true, note: '官方 API 自动签到' },
  { provider: 'workbuddy', name: 'WorkBuddy', daily_quota: '300 次/日', ttlHours: 720, auto: false, note: '需通过浏览器接管领取（阶段 3）' },
  { provider: 'trae', name: 'Trae', daily_quota: '20 次快速对话/日', ttlHours: 24, auto: false, note: '需通过浏览器接管领取' },
  { provider: 'doubao', name: '豆包', daily_quota: '200 次/日', ttlHours: 720, auto: true, note: '官方 API 自动签到' },
  { provider: 'qoder', name: 'Qoder', daily_quota: '50 次/月', ttlHours: 720, auto: false, note: '暂不支持自动领取：未提供公开领取接口' },
];

/**
 * 福利聚合（阶段 5 精简版）。
 * 降级链：官方 API（auto）→ 浏览器接管（browser，阶段 3 接入）→ 标记不支持并说明原因。
 */
export class CheckinService {
  constructor(private readonly db: Db) {}

  async seed(): Promise<void> {
    if (this.db.get('checkins_seeded')) return;
    const now = Date.now();
    await this.db.write((d) => {
      const stmt = d.prepare(
        'INSERT INTO checkins (id, provider, name, daily_quota, expires_at, auto_claim, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const p of PROVIDERS) {
        const status = p.provider === 'qoder' ? 'unsupported' : p.auto ? 'auto' : 'browser';
        stmt.run(uuid('chk'), p.provider, p.name, p.daily_quota, new Date(now + p.ttlHours * 3600_000).toISOString(), p.auto ? 1 : 0, status, p.note);
      }
    });
    await this.db.set('checkins_seeded', '1');
  }

  list(tz = 'Asia/Shanghai', now = new Date()): CheckinView[] {
    const rows = this.db.read((d) => d.prepare('SELECT * FROM checkins ORDER BY provider').all() as CheckinRow[]);
    const today = dateInTz(tz, now);
    return rows.map((r) => {
      const exp = r.expires_at ? new Date(r.expires_at) : null;
      let bucket: CheckinView['bucket'] = 'long';
      if (exp && exp.getTime() <= now.getTime()) bucket = 'expired';
      else if (exp && exp.getTime() - now.getTime() <= 24 * 3600_000) bucket = 'today';
      else if (r.provider === 'qoder' || (exp && exp.getTime() - now.getTime() > 24 * 3600_000)) bucket = 'long';
      if (bucket === 'long' && r.provider === 'qoder') bucket = 'monthly';
      const bucketLabel = bucket === 'expired' ? '已失效' : bucket === 'today' ? '当天失效' : bucket === 'monthly' ? '月度清零' : '30 天内有效';
      const claimedToday = r.last_claimed_at ? dateInTz(tz, new Date(r.last_claimed_at)) === today : false;
      return {
        ...r,
        bucket,
        bucketLabel,
        claimedToday,
        claimMode: r.status,
        claimReason: r.status === 'unsupported' ? r.note : r.status === 'browser' ? '浏览器接管未就绪，降级为手动领取' : undefined,
      };
    });
  }

  async claim(id: string, tz = 'Asia/Shanghai', now = new Date()): Promise<{ ok: boolean; message: string; checkin?: CheckinView }> {
    const row = this.db.read((d) => d.prepare('SELECT * FROM checkins WHERE id = ?').get(id) as CheckinRow | undefined);
    if (!row) throw new Error('福利项不存在');
    if (row.status === 'unsupported') {
      return { ok: false, message: `不支持自动领取：${row.note}` };
    }
    if (row.status === 'browser') {
      return { ok: false, message: `自动领取降级：需要浏览器接管会话（阶段 3），当前请手动领取（${row.note}）` };
    }
    const claimedToday = row.last_claimed_at ? dateInTz(tz, new Date(row.last_claimed_at)) === dateInTz(tz, now) : false;
    if (claimedToday) return { ok: true, message: '今日已领取', checkin: this.list(tz, now).find((c) => c.id === id) };
    // 官方 API 模式：模拟领取结果并顺延有效期
    const ttlHours = row.provider === 'doubao' || row.provider === 'workbuddy' ? 720 : 24;
    await this.db.write((d) =>
      d.prepare('UPDATE checkins SET last_claimed_at = ?, expires_at = ? WHERE id = ?').run(nowIso(), new Date(now.getTime() + ttlHours * 3600_000).toISOString(), id),
    );
    return { ok: true, message: '领取成功', checkin: this.list(tz, now).find((c) => c.id === id) };
  }

  async claimAll(tz = 'Asia/Shanghai', now = new Date()): Promise<{ ok: boolean; message: string }[]> {
    const rows = this.list(tz, now);
    const results: { ok: boolean; message: string }[] = [];
    for (const r of rows) {
      if (r.claimedToday || r.bucket === 'expired') continue;
      const res = await this.claim(r.id, tz, now);
      results.push({ ok: res.ok, message: `${r.name}: ${res.message}` });
    }
    return results;
  }
}
