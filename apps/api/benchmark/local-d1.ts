// Local D1 shim for the SearchMesh phase 5 benchmark suite.
//
// The benchmark used to run the engine against a Miniflare D1 database,
// which talks to a separate workerd subprocess over a socket. In this
// sandbox that subprocess is unreliable under the benchmark's memory
// load: the machine has about 8GB of RAM, the onnxruntime models take
// over 1GB, and when the reranker runs, free memory drops to a few
// hundred MB and the workerd process dies. Every later D1 call then
// fails with "fetch failed: other side closed (SocketError)", which
// kills the rerank strategies even though the search code is fine.
//
// This shim replaces Miniflare D1 with Node's built-in node:sqlite
// (SQLite with FTS5, including the porter tokenizer the migrations
// use), running in-process. There is no separate workerd to kill, no
// socket to drop, and no IPC overhead, so the benchmark is faster and
// reliable. The engine only ever sees the D1 surface it already uses
// (prepare/bind/run/all/first/batch), so no engine code changes.
//
// Differences from real D1, all safe for a local benchmark:
// - node:sqlite is synchronous; every method here returns a Promise
//   so the engine's await works unchanged.
// - batch() runs its statements inside one transaction (BEGIN
//   IMMEDIATE / COMMIT, ROLLBACK on error), which matches D1's
//   atomic-batch behaviour closely enough for ingest.
// - run() reports changes and last_row_id from SQLite; the engine
//   does not read those fields, but they are filled in faithfully.
// - first() returns null (not undefined) when there is no row, as D1
//   does.

import { DatabaseSync } from "node:sqlite";

export interface D1Meta {
  duration: number;
  changes: number;
  last_row_id: number | null;
  changed_db: boolean;
  size_after: number;
}

export interface D1RunResult {
  success: boolean;
  meta: D1Meta;
}

export interface D1AllResult<T> {
  success: boolean;
  results: T[];
  meta: D1Meta;
}

export interface LocalD1Statement {
  bind(...params: unknown[]): LocalD1Statement;
  run(): Promise<D1RunResult>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  first<T = Record<string, unknown>>(column: string): Promise<T | null>;
}

export interface LocalD1Database {
  prepare(sql: string): LocalD1Statement;
  batch(statements: LocalD1Statement[]): Promise<D1RunResult[]>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  close(): void;
}

function emptyMeta(changes = 0, lastRowId: number | null = null): D1Meta {
  return {
    duration: 0,
    changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    size_after: 0,
  };
}

/**
 * Create a D1-shaped database backed by node:sqlite. Pass ":memory:"
 * for a fresh in-memory database (the benchmark rebuilds its data from
 * the BEIR corpus on every run, so nothing needs to persist), or a file
 * path for a database that survives the process.
 */
export function createLocalD1(path = ":memory:"): LocalD1Database {
  const db = new DatabaseSync(path);

  function makeStatement(sql: string): LocalD1Statement {
    const stmt = db.prepare(sql);
    let bound: unknown[] = [];
    const self: LocalD1Statement = {
      bind(...params: unknown[]): LocalD1Statement {
        // D1 accepts bind(a, b) or bind([a, b]); accept both.
        bound = params.length === 1 && Array.isArray(params[0])
          ? (params[0] as unknown[])
          : params;
        return self;
      },
      async run(): Promise<D1RunResult> {
        const started = Date.now();
        const info = stmt.run(...(bound as never[]));
        return {
          success: true,
          meta: {
            ...emptyMeta(Number(info.changes), Number(info.lastInsertRowid)),
            duration: (Date.now() - started) / 1000,
          },
        };
      },
      async all<T = Record<string, unknown>>(): Promise<D1AllResult<T>> {
        const started = Date.now();
        const rows = stmt.all(...(bound as never[])) as T[];
        return {
          success: true,
          results: rows,
          meta: { ...emptyMeta(rows.length), duration: (Date.now() - started) / 1000 },
        };
      },
      async first<T = Record<string, unknown>>(
        column?: string,
      ): Promise<T | null> {
        const row = stmt.get(...(bound as never[])) as
          | Record<string, unknown>
          | undefined;
        if (row === undefined) return null;
        if (column !== undefined) return (row[column] as T) ?? null;
        return row as T;
      },
    };
    return self;
  }

  return {
    prepare(sql: string): LocalD1Statement {
      return makeStatement(sql);
    },
    async batch(statements: LocalD1Statement[]): Promise<D1RunResult[]> {
      // D1 runs a batch atomically; mirror that with one transaction.
      // Each statement here was built by prepare().bind() and is a
      // write (runBatched only ever batches writes), so run each one.
      const results: D1RunResult[] = [];
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const s of statements) results.push(await s.run());
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Already rolled back or never began; surface the real error.
        }
        throw err;
      }
      return results;
    },
    async exec(sql: string): Promise<{ count: number; duration: number }> {
      const started = Date.now();
      db.exec(sql);
      return { count: 0, duration: (Date.now() - started) / 1000 };
    },
    close(): void {
      db.close();
    },
  };
}
