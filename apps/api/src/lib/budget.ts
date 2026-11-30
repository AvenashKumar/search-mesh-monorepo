// Daily budget tracking, per docs/api-contract.md.
// Counters live in the BudgetCounter Durable Object (SQLite, per workspace
// per UTC day). When the DO binding is unavailable (local dev without the
// DO, unit tests) an in-memory fallback keeps the same math; it is
// per-isolate and best effort, and must never be relied on in production.
//
// Effective limits (the contract's stop points, leaving headroom for the
// account's other D1 databases): d1_reads stops at 4,500,000 of the
// 5,000,000 account limit, d1_writes stops at 90,000 of 100,000.
// NOTE: the search example in the contract shows a d1_reads limit of
// 5,000,000; this module uses the 4,500,000 stop point from the Budgets
// section, which is the operative limit.

import type { Env } from "../env";
import { ApiError } from "./errors";

export type BudgetName = "d1_reads" | "d1_writes" | "worker_requests" | "neurons";

export const BUDGET_LIMITS: Record<BudgetName, number> = {
  d1_reads: 4_500_000,
  d1_writes: 90_000,
  worker_requests: 100_000,
  neurons: 10_000,
};

export const BUDGET_NAMES: BudgetName[] = [
  "d1_reads",
  "d1_writes",
  "worker_requests",
  "neurons",
];

export interface BudgetStatus {
  name: BudgetName;
  used: number;
  limit: number;
  remaining: number;
  reset_at: string;
}

/** UTC date key, e.g. "2026-11-30". */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Next 00:00 UTC after `date`, as an ISO 8601 string. */
export function nextResetAt(date: Date): string {
  const next = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  );
  return next.toISOString();
}

export function buildStatus(
  name: BudgetName,
  used: number,
  now = new Date(),
): BudgetStatus {
  const limit = BUDGET_LIMITS[name];
  return {
    name,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    reset_at: nextResetAt(now),
  };
}

// In-memory fallback, keyed by workspace, UTC day, and budget name.
const memoryCounters = new Map<string, number>();

function memoryKey(workspaceId: string, day: string, name: BudgetName): string {
  return `${workspaceId}|${day}|${name}`;
}

function memoryGet(workspaceId: string, day: string, name: BudgetName): number {
  return memoryCounters.get(memoryKey(workspaceId, day, name)) ?? 0;
}

function memoryAdd(
  workspaceId: string,
  day: string,
  name: BudgetName,
  amount: number,
): void {
  const key = memoryKey(workspaceId, day, name);
  memoryCounters.set(key, (memoryCounters.get(key) ?? 0) + amount);
}

interface DoResponse {
  counters?: Record<string, number>;
  used?: number;
  ok?: boolean;
}

async function doFetch(
  env: Env,
  workspaceId: string,
  day: string,
  body: Record<string, unknown>,
): Promise<DoResponse | null> {
  const ns = env.BUDGET_COUNTER;
  if (!ns) return null;
  try {
    const id = ns.idFromName(`${workspaceId}:${day}`);
    const stub = ns.get(id);
    const res = await stub.fetch(
      new Request("http://budget-counter/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, day, ...body }),
      }),
    );
    if (!res.ok) return null;
    return (await res.json()) as DoResponse;
  } catch {
    return null;
  }
}

export async function getBudgets(
  env: Env,
  workspaceId: string,
  now = new Date(),
): Promise<BudgetStatus[]> {
  const day = utcDay(now);
  const fromDo = await doFetch(env, workspaceId, day, { action: "get" });
  if (fromDo?.counters) {
    return BUDGET_NAMES.map((name) =>
      buildStatus(name, fromDo.counters?.[name] ?? 0, now),
    );
  }
  return BUDGET_NAMES.map((name) =>
    buildStatus(name, memoryGet(workspaceId, day, name), now),
  );
}

export async function getBudgetStatus(
  env: Env,
  workspaceId: string,
  name: BudgetName,
  now = new Date(),
): Promise<BudgetStatus> {
  const budgets = await getBudgets(env, workspaceId, now);
  const found = budgets.find((b) => b.name === name);
  if (!found) throw new Error(`Unknown budget ${name}`);
  return found;
}

/** Record usage. Never throws; a failed counter write must not fail a request. */
export async function recordUsage(
  env: Env,
  workspaceId: string,
  name: BudgetName,
  amount: number,
  now = new Date(),
): Promise<void> {
  if (amount <= 0) return;
  const day = utcDay(now);
  const res = await doFetch(env, workspaceId, day, {
    action: "increment",
    name,
    amount,
  });
  if (res === null) {
    memoryAdd(workspaceId, day, name, amount);
  }
}

/**
 * Check whether `amount` more units of `name` fit in today's budget.
 * Returns the status so the caller can name the reset time in the error.
 */
export async function checkBudget(
  env: Env,
  workspaceId: string,
  name: BudgetName,
  amount: number,
  now = new Date(),
): Promise<{ allowed: boolean; status: BudgetStatus }> {
  const status = await getBudgetStatus(env, workspaceId, name, now);
  return { allowed: status.used + amount <= status.limit, status };
}

/** Throw a 429 budget_exceeded error when the budget does not fit. */
export async function requireBudget(
  env: Env,
  workspaceId: string,
  name: BudgetName,
  amount: number,
  now = new Date(),
): Promise<BudgetStatus> {
  const { allowed, status } = await checkBudget(env, workspaceId, name, amount, now);
  if (!allowed) {
    throw new ApiError(
      429,
      "budget_exceeded",
      `Daily ${name} budget exhausted, try again after ${status.reset_at}`,
    );
  }
  return status;
}

/** Budget headers for a response, per the contract. */
export function budgetHeaders(statuses: BudgetStatus[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const s of statuses) {
    headers[`X-SearchMesh-Budget-${s.name}`] = `${s.remaining}/${s.limit}`;
  }
  if (statuses.length > 0) {
    headers["X-SearchMesh-Reset-At"] = statuses[0].reset_at;
  } else {
    headers["X-SearchMesh-Reset-At"] = nextResetAt(new Date());
  }
  return headers;
}
