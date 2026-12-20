// BudgetCounter Durable Object (SQLite storage).
// One instance per workspace per UTC day (idFromName(`${workspaceId}:${day}`)).
// Protocol: POST with a JSON body.
//   { action: "get", workspaceId, day } -> { counters: { d1_reads, d1_writes, worker_requests, neurons } }
//   { action: "increment", workspaceId, day, name, amount } -> { counters }
//   { action: "check", workspaceId, day, name, amount } -> { allowed, used, limit, remaining, reset_at }
// Limits are the SearchMesh stop points from docs/api-contract.md.

import type { Env } from "../env";
import { BUDGET_LIMITS, nextResetAt, utcDay, type BudgetName } from "../lib/budget";

const NAMES: BudgetName[] = ["d1_reads", "d1_writes", "worker_requests", "neurons"];

export class BudgetCounter {
  private sql: SqlStorage;

  constructor(state: DurableObjectState, _env: Env) {
    this.sql = state.storage.sql;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS counters (
        workspace_id TEXT NOT NULL,
        day TEXT NOT NULL,
        name TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, day, name)
      )`,
    );
  }

  private getCounters(workspaceId: string, day: string): Record<BudgetName, number> {
    const out: Record<BudgetName, number> = {
      d1_reads: 0,
      d1_writes: 0,
      worker_requests: 0,
      neurons: 0,
    };
    const rows = this.sql
      .exec(
        "SELECT name, used FROM counters WHERE workspace_id = ? AND day = ?",
        workspaceId,
        day,
      )
      .toArray() as { name: string; used: number }[];
    for (const row of rows) {
      if ((NAMES as string[]).includes(row.name)) {
        out[row.name as BudgetName] = row.used;
      }
    }
    return out;
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const body = (await request.json()) as {
        action?: string;
        workspaceId?: string;
        day?: string;
        name?: string;
        amount?: number;
        key?: string;
        windowStart?: number;
      };
      if (body.action === "rate_limit") {
        const key = String(body.key ?? "");
        const windowStart = Math.floor(body.windowStart ?? 0);
        if (!key || key.length > 200) {
          return Response.json({ error: { code: "validation_error", message: "key is required" } }, { status: 400 });
        }
        this.sql.exec(
          `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (key) DO UPDATE SET count = count + 1`,
          key, windowStart,
        );
        // Windows are short, so old rows are dead weight. Pruning by the
        // caller's own window keeps the table small without a Cron.
        this.sql.exec("DELETE FROM rate_limits WHERE window_start < ?", windowStart - 86400);
        const rows = this.sql.exec("SELECT count FROM rate_limits WHERE key = ?", key)
          .toArray() as { count: number }[];
        return Response.json({ count: rows[0]?.count ?? 1 });
      }
      const workspaceId = body.workspaceId ?? "";
      const day = body.day ?? utcDay(new Date());
      if (!workspaceId) {
        return Response.json(
          { error: { code: "validation_error", message: "workspaceId is required" } },
          { status: 400 },
        );
      }
      if (body.action === "increment") {
        const name = body.name as BudgetName;
        const amount = Math.floor(body.amount ?? 0);
        if (!(NAMES as string[]).includes(name) || amount <= 0) {
          return Response.json(
            { error: { code: "validation_error", message: "Invalid name or amount" } },
            { status: 400 },
          );
        }
        this.sql.exec(
          `INSERT INTO counters (workspace_id, day, name, used) VALUES (?, ?, ?, ?)
           ON CONFLICT (workspace_id, day, name) DO UPDATE SET used = used + excluded.used`,
          workspaceId,
          day,
          name,
          amount,
        );
        return Response.json({ counters: this.getCounters(workspaceId, day) });
      }
      if (body.action === "check") {
        const name = body.name as BudgetName;
        const amount = Math.floor(body.amount ?? 0);
        if (!(NAMES as string[]).includes(name) || amount < 0) {
          return Response.json(
            { error: { code: "validation_error", message: "Invalid name or amount" } },
            { status: 400 },
          );
        }
        const counters = this.getCounters(workspaceId, day);
        const limit = BUDGET_LIMITS[name];
        const used = counters[name];
        return Response.json({
          allowed: used + amount <= limit,
          used,
          limit,
          remaining: Math.max(0, limit - used),
          reset_at: nextResetAt(new Date()),
        });
      }
      // Default action: get.
      return Response.json({ counters: this.getCounters(workspaceId, day) });
    } catch (err) {
      const message = err instanceof Error ? err.message : "BudgetCounter failed";
      return Response.json(
        { error: { code: "internal_error", message } },
        { status: 500 },
      );
    }
  }
}
