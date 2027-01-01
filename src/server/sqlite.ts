import { createRequire } from 'node:module';

export interface SqliteStatementLike {
  run(...args: unknown[]): { changes: number; lastInsertRowid: number };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
}

export interface SqliteHandle {
  pragma(sql: string, opts?: { simple?: boolean }): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatementLike;
  transaction<T extends (...args: any[]) => any>(fn: T): T;
  close(): void;
}

export function openSqlite(file: string, opts: { readonly?: boolean; fileMustExist?: boolean } = {}): SqliteHandle {
  if (process.env.NEXUS_SQLITE_DRIVER !== 'node:sqlite') {
    try {
      const req = createRequire(import.meta.url);
      const BetterSqlite = req('better-sqlite3');
      const handle: DatabaseLike = new BetterSqlite(file, { readonly: Boolean(opts.readonly), fileMustExist: Boolean(opts.fileMustExist) });
      return handle as unknown as SqliteHandle;
    } catch {
      // 内置运行时（如 Android Termux 环境）无原生 .node 扩展时回退到 Node 内置 SQLite
    }
  }
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite');
  const db = new DatabaseSync(file, {
    open: true,
    readOnly: Boolean(opts.readonly),
  });
  return createNodeSqliteHandle(db);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
interface DatabaseLike {
  pragma: unknown;
}

function wrapStmt(stmt: any): SqliteStatementLike {
  return {
    run: (...args: unknown[]) => {
      const info = stmt.run(...args);
      return { changes: Number(info.changes ?? 0), lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    get: (...args: unknown[]) => stmt.get(...args),
    all: (...args: unknown[]) => stmt.all(...args),
  };
}

function createNodeSqliteHandle(db: any): SqliteHandle {
  const handle: SqliteHandle = {
    pragma(sql: string, opts?: { simple?: boolean }) {
      const clean = sql.trim();
      const isWrite = /=/.test(clean) && !/^integrity_check/i.test(clean);
      if (opts?.simple) {
        const rows = db.prepare(`PRAGMA ${clean}`).all();
        return rows && rows.length ? Object.values(rows[0])[0] : undefined;
      }
      if (isWrite) {
        db.exec(`PRAGMA ${clean}`);
        return undefined;
      }
      return db.prepare(`PRAGMA ${clean}`).all();
    },
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => wrapStmt(db.prepare(sql)),
    transaction: <T extends (...args: any[]) => any>(fn: T): T =>
      ((...args: any[]) => {
        db.exec('BEGIN');
        try {
          const out = fn(...args);
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* ignore rollback failure */
          }
          throw err;
        }
      }) as T,
    close: () => db.close(),
  };
  return handle;
}
