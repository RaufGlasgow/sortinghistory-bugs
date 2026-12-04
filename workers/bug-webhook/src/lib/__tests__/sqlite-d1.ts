// Test helper: a real SQLite (node:sqlite, in memory) behind the D1 shape the worker uses,
// so case-choice-store.ts SQL (upserts, conditional updates) runs for real in tests.
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../bbe';

// node:sqlite is loaded at run time (vite rewrites static "node:sqlite" imports); minimal types here
// because the worker's tsconfig has no Node types.
type SqlArg = string | number | null;
export interface SqliteStatement {
  get(...a: SqlArg[]): unknown;
  all(...a: SqlArg[]): unknown[];
  run(...a: SqlArg[]): { changes: number | bigint };
}
export interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
}
declare const process: { getBuiltinModule(name: string): { DatabaseSync: new (path: string) => SqliteDb } };
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

export function createSqliteD1(): { db: D1DatabaseLike; raw: SqliteDb } {
  const raw = new DatabaseSync(':memory:');
  const prepare = (sql: string): D1PreparedStatementLike => {
    let args: unknown[] = [];
    const norm = () => args.map((a) => (typeof a === 'boolean' ? Number(a) : a)) as SqlArg[];
    const stmt: D1PreparedStatementLike = {
      bind: (...a: unknown[]) => {
        args = a;
        return stmt;
      },
      first: async <T,>() => (raw.prepare(sql).get(...norm()) as T | undefined) ?? null,
      all: async <T,>() => ({ results: raw.prepare(sql).all(...norm()) as T[], success: true, meta: {} }) as never,
      run: async <T,>() => {
        const r = raw.prepare(sql).run(...norm());
        return { results: [] as T[], success: true, meta: { changes: Number(r.changes) } } as never;
      },
    };
    return stmt;
  };
  return { db: { prepare }, raw };
}
