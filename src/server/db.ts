import fs from 'node:fs';
import path from 'node:path';
import { openSqlite, SqliteHandle } from './sqlite.js';

export const SCHEMA_VERSION = 4;

/** 每个迁移必须幂等（可重复执行），便于 PostgreSQL 侧同名脚本对齐。 */
export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '0001_init',
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  kdf_salt TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  recovery_wrapped_dek TEXT,
  key_version INTEGER NOT NULL DEFAULT 1,
  password_changed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS device_auth (
  id TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  device_code_hash TEXT NOT NULL UNIQUE,
  client_name TEXT,
  status TEXT NOT NULL,
  user_id INTEGER,
  access_token_hash TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  last_polled_at TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT,
  ciphertext TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_credential_id TEXT,
  models TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS prompt_layers (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope, scope_id)
);
CREATE TABLE IF NOT EXISTS model_routes (
  id TEXT PRIMARY KEY,
  match_kind TEXT NOT NULL,
  match_value TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  UNIQUE(match_kind, match_value)
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  role TEXT,
  idempotency_key TEXT UNIQUE,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  recover_policy TEXT NOT NULL DEFAULT 'rerun',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  level TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_dead_letter (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  payload TEXT NOT NULL,
  error TEXT,
  failed_at TEXT NOT NULL,
  replayed_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  request_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT,
  outcome TEXT NOT NULL DEFAULT 'ok',
  meta TEXT NOT NULL DEFAULT '{}',
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS themes (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  css TEXT NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mascots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  manifest TEXT NOT NULL DEFAULT '{}',
  sprites TEXT NOT NULL DEFAULT '{}',
  builtin INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS checkins (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  daily_quota TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  auto_claim INTEGER NOT NULL DEFAULT 0,
  last_claimed_at TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  note TEXT
);
CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  provider_id TEXT,
  provider_label TEXT,
  model TEXT,
  project TEXT,
  task_id TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_records(ts);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT,
  source TEXT,
  target_agent TEXT,
  manifest TEXT NOT NULL DEFAULT '{}',
  installed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'installed',
  UNIQUE(name, target_agent)
);
CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  manifest TEXT NOT NULL,
  checksum TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'interval',
  schedule TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  stages TEXT NOT NULL DEFAULT '{"collect":true,"analyze":true,"summarize":true,"notify":true,"archive":true}',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  checksum TEXT,
  schema_version INTEGER NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  note TEXT
);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  alias TEXT,
  agent TEXT,
  thinking_depth TEXT NOT NULL DEFAULT 'medium',
  thinking_budget INTEGER NOT NULL DEFAULT 0,
  thinking_mode INTEGER NOT NULL DEFAULT 1,
  model_ref TEXT,
  system_prompt TEXT,
  messages TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS permission_rules (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  provider_id TEXT,
  caps TEXT NOT NULL DEFAULT '{}',
  UNIQUE(agent, provider_id)
);
CREATE TABLE IF NOT EXISTS trusted_keys (
  key_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  not_before TEXT,
  not_after TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    id: '0002_personas',
    sql: `
CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  identity TEXT NOT NULL,
  behavior TEXT NOT NULL,
  capability TEXT NOT NULL,
  memory TEXT NOT NULL,
  collaboration TEXT NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scheduled_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  status TEXT NOT NULL
);
`,
  },
  {
    id: '0003_control_plane',
    sql: `
ALTER TABLE plugins ADD COLUMN source TEXT;
ALTER TABLE plugins ADD COLUMN package_dir TEXT;
ALTER TABLE plugins ADD COLUMN signature TEXT;
ALTER TABLE plugins ADD COLUMN key_id TEXT;
ALTER TABLE plugins ADD COLUMN permissions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE plugins ADD COLUMN last_error TEXT;
ALTER TABLE plugins ADD COLUMN last_good_version TEXT;

CREATE TABLE IF NOT EXISTS plugin_approvals (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  permission TEXT NOT NULL,
  action TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE TABLE IF NOT EXISTS plugin_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  plugin_id TEXT,
  method TEXT,
  status TEXT NOT NULL,
  permission TEXT,
  ms INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config_encrypted TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '{"read":true,"write":false}',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_check_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  kind TEXT,
  operation TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  ms INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS ssh_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'password',
  credential_encrypted TEXT NOT NULL,
  forwards TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'unknown',
  last_check_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT,
  token_encrypted TEXT,
  capabilities TEXT NOT NULL DEFAULT '{}',
  weight REAL NOT NULL DEFAULT 1,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'online',
  last_seen TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'warn',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  task_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS budget_rules (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT NOT NULL DEFAULT '',
  window TEXT NOT NULL DEFAULT 'month',
  limit_usd REAL NOT NULL,
  thresholds TEXT NOT NULL DEFAULT '[80,100]',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_fired TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope, scope_id, window)
);
CREATE TABLE IF NOT EXISTS terminal_logs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  log TEXT NOT NULL DEFAULT ''
);
`,
  },
  {
    id: '0004_v040',
    sql: `
CREATE TABLE IF NOT EXISTS agent_takeovers (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  provider_id TEXT,
  model TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT 'builtin',
  model TEXT,
  provider_id TEXT,
  color TEXT NOT NULL DEFAULT '#2679d8',
  soul TEXT NOT NULL DEFAULT '',
  group_name TEXT,
  working_dir TEXT,
  authorized_roots TEXT NOT NULL DEFAULT '[]',
  permission_mode TEXT NOT NULL DEFAULT 'same_as_chat',
  template_id TEXT NOT NULL DEFAULT 'blank',
  paused INTEGER NOT NULL DEFAULT 0,
  allow_delegation INTEGER NOT NULL DEFAULT 0,
  look_around_enabled INTEGER NOT NULL DEFAULT 0,
  skills TEXT NOT NULL DEFAULT '[]',
  schedules TEXT NOT NULL DEFAULT '[]',
  channels TEXT NOT NULL DEFAULT '{}',
  exec_config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_chats (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  status TEXT NOT NULL DEFAULT 'idle',
  session_id TEXT,
  group_id TEXT,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_messages (
  id TEXT PRIMARY KEY,
  bot_id TEXT,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL,
  agent_id TEXT,
  content TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_messages_chat ON bot_messages(chat_id, created_at);
CREATE TABLE IF NOT EXISTS bot_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  member_ids TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL DEFAULT 'parallel',
  coordinator_id TEXT,
  auto_relay INTEGER NOT NULL DEFAULT 0,
  working_dir TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_grants (
  id TEXT PRIMARY KEY,
  source_bot_id TEXT NOT NULL,
  target_bot_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'read_only',
  note TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_delegations (
  id TEXT PRIMARY KEY,
  source_bot_id TEXT,
  target_bot_id TEXT NOT NULL,
  target_url TEXT,
  scope TEXT NOT NULL DEFAULT 'read_only',
  input TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  direction TEXT NOT NULL DEFAULT 'outbound',
  audit TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS skill_library (
  slug TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'user',
  project_root TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  source TEXT NOT NULL DEFAULT 'local',
  dir_path TEXT NOT NULL,
  body TEXT NOT NULL,
  synced_targets TEXT NOT NULL DEFAULT '[]',
  is_third_party INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (slug, scope, project_root)
);
CREATE TABLE IF NOT EXISTS gh_accounts (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  html_url TEXT,
  credential_id TEXT,
  scopes TEXT,
  source TEXT NOT NULL DEFAULT 'pat',
  api_url TEXT NOT NULL DEFAULT 'https://api.github.com',
  created_at TEXT NOT NULL,
  last_check_at TEXT
);
`,
  },
];

export interface DbOptions {
  dataDir: string;
  verbose?: boolean;
}

export class Db {
  raw: SqliteHandle;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.raw = this.open();
    this.migrate();
  }

  private open(): SqliteHandle {
    const file = path.join(this.dataDir, 'nexus.db');
    const raw = openSqlite(file);
    // 规格要求：WAL + busy_timeout 5000ms
    raw.pragma('journal_mode = WAL');
    raw.pragma('synchronous = NORMAL');
    raw.pragma('busy_timeout = 5000');
    raw.pragma('foreign_keys = ON');
    return raw;
  }

  /** 恢复备份后重新打开连接（WAL/SHM 已被替换） */
  reopen(): void {
    this.raw = this.open();
    this.migrate();
  }

  migrate(): void {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    this.raw.transaction(() => {
      for (const m of MIGRATIONS) {
        const done = this.raw.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(m.id);
        if (done) continue;
        this.raw.exec(m.sql);
        this.raw.prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(m.id, new Date().toISOString());
      }
      this.raw
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('schema_version', String(SCHEMA_VERSION));
    })();
  }

  /** 单写者队列：所有写事务排队串行执行 */
  write<T>(fn: (db: SqliteHandle) => T): Promise<T> {
    const run = async () => {
      const tx = this.raw.transaction((inner: (d: SqliteHandle) => T) => inner(this.raw));
      return tx(fn);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  read<T>(fn: (db: SqliteHandle) => T): T {
    return fn(this.raw);
  }

  get(key: string): string | undefined {
    const row = this.raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  async set(key: string, value: string): Promise<void> {
    await this.write((db) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value));
  }

  async close(): Promise<void> {
    // 等待队列排空再关闭，避免写入丢失
    await this.chain.catch(() => undefined);
    try {
      this.raw.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      /* 关闭时 checkpoint 失败无需中断退出 */
    }
    this.raw.close();
  }
}

export function openDb(dataDir: string): Db {
  return new Db(dataDir);
}

export function journalMode(db: Db): string {
  const row = db.raw.pragma('journal_mode', { simple: true });
  return String(row);
}
