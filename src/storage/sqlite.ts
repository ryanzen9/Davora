import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import type { DatabaseResult, DatabaseStatement, MetadataDatabase } from "./types.ts";

export interface SqliteDatabase extends MetadataDatabase {
  readonly raw: DatabaseSync;
  close(): void;
}

interface StatementSpec {
  sql: string;
  values: SQLInputValue[];
}

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value as SQLInputValue;
}

function toPlainRow<T>(row: unknown): T {
  return { ...(row as Record<string, unknown>) } as T;
}

export function openSqliteDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const sqlite = new DatabaseSync(dbPath, {
    enableForeignKeyConstraints: true,
    timeout: 5000,
  });
  sqlite.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA synchronous = NORMAL;");
  }
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  const specs = new WeakMap<DatabaseStatement, StatementSpec>();
  const totalChangesStmt = sqlite.prepare("SELECT total_changes() AS total");
  let closed = false;

  const totalChanges = () => Number((totalChangesStmt.get() as { total: number }).total);

  const makeStatement = (sql: string, values: SQLInputValue[] = []): DatabaseStatement => {
    const stmt: DatabaseStatement = {
      bind(...args: unknown[]): DatabaseStatement {
        return makeStatement(sql, args.map(normalizeParam));
      },
      async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...values) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (column !== undefined) return (row[column] ?? null) as T | null;
        return toPlainRow<T>(row);
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        const rows = sqlite.prepare(sql).all(...values);
        return { results: rows.map((row) => toPlainRow<T>(row)) };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const result = sqlite.prepare(sql).run(...values);
        return { meta: { changes: Number(result.changes) } };
      },
    };
    specs.set(stmt, { sql, values });
    return stmt;
  };

  return {
    raw: sqlite,
    prepare(query: string): DatabaseStatement {
      return makeStatement(query);
    },
    async batch<T = Record<string, unknown>>(
      statements: DatabaseStatement[],
    ): Promise<DatabaseResult<T>[]> {
      if (statements.length === 0) return [];
      const resolved = statements.map((statement) => {
        const spec = specs.get(statement);
        if (!spec) throw new Error("Foreign statement passed to SQLite batch()");
        return spec;
      });
      const results: DatabaseResult<T>[] = [];
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        for (const { sql, values } of resolved) {
          // Match D1 behavior when a migration splitter yields a comment-only chunk.
          if (!sql.replace(/--[^\n]*/g, "").trim()) {
            results.push({ results: [], meta: { changes: 0 } });
            continue;
          }
          const before = totalChanges();
          const rows = sqlite.prepare(sql).all(...values);
          const changes = totalChanges() - before;
          results.push({
            results: rows.map((row) => toPlainRow<T>(row)),
            meta: { changes },
          });
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          // Preserve the original SQL failure when the transaction was already aborted.
        }
        throw error;
      }
      return results;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (dbPath !== ":memory:") {
        try {
          sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Best-effort checkpoint during shutdown.
        }
      }
      sqlite.close();
    },
  };
}

export interface MigrationOptions {
  migrationsDir?: string;
  through?: number;
}

export interface MigrationSummary {
  applied: string[];
  total: number;
}

export function applySqliteMigrations(
  db: SqliteDatabase | DatabaseSync,
  options: MigrationOptions = {},
): MigrationSummary {
  const raw = db instanceof DatabaseSync ? db : db.raw;
  const migrationsDir =
    options.migrationsDir ?? fileURLToPath(new NodeURL("../../migrations", import.meta.url));
  raw.exec(
    "CREATE TABLE IF NOT EXISTS davora_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL);",
  );
  const allFiles = readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  const selected = options.through === undefined ? allFiles : allFiles.slice(0, options.through);
  const appliedRows = raw.prepare("SELECT name FROM davora_migrations ORDER BY name").all() as {
    name: string;
  }[];
  const appliedSet = new Set(appliedRows.map((row) => row.name));

  let sawPending = false;
  for (const name of selected) {
    if (!appliedSet.has(name)) {
      sawPending = true;
    } else if (sawPending) {
      throw new Error(`Out-of-order migration state detected at ${name}`);
    }
  }

  const recordStmt = raw.prepare("INSERT INTO davora_migrations(name, applied_at) VALUES (?, ?)");
  const newlyApplied: string[] = [];
  for (const name of selected) {
    if (appliedSet.has(name)) continue;
    const sql = readFileSync(join(migrationsDir, name), "utf8");
    raw.exec("BEGIN IMMEDIATE");
    try {
      raw.exec(sql);
      const fkViolations = raw.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        throw new Error(`Foreign key check failed after applying migration ${name}`);
      }
      recordStmt.run(name, new Date().toISOString());
      raw.exec("COMMIT");
      newlyApplied.push(name);
    } catch (error) {
      try {
        raw.exec("ROLLBACK");
      } catch {
        // Preserve migration error.
      }
      throw new Error(`Failed to apply migration ${name}: ${String(error)}`, { cause: error });
    }
  }
  return { applied: newlyApplied, total: selected.length };
}
