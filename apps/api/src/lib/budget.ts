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
import { sha256Hex } from "./db";

// The Free plan limits below belong to the Cloudflare account, not to one
// workspace, so per-workspace counters alone cannot protect them: every
// new workspace would start with a fresh copy of the whole allowance.
// Every recorded unit therefore also lands on this account-wide counter,
// and every check has to fit both. The workspace counter stays because
// the UI shows people their own usage.
export const ACCOUNT_BUDGET_ID = "__account__";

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

async function recordUsageFor(
  env: Env, id: string, name: BudgetName, amount: number, day: string,
): Promise<void> {
  const res = await doFetch(env, id, day, { action: "increment", name, amount });
  if (res === null) memoryAdd(id, day, name, amount);
}

/** Record usage, on the workspace and on the account-wide counter. Never
 * throws; a failed counter write must not fail a request. */
export async function recordUsage(
  env: Env,
  workspaceId: string,
  name: BudgetName,
  amount: number,
  now = new Date(),
): Promise<void> {
  if (amount <= 0) return;
  const day = utcDay(now);
  await recordUsageFor(env, workspaceId, name, amount, day);
  if (workspaceId !== ACCOUNT_BUDGET_ID) {
    await recordUsageFor(env, ACCOUNT_BUDGET_ID, name, amount, day);
  }
}

/** Test helper for the in-memory fallback. The account counter means one
 * test that exhausts a budget would otherwise leak into every later test
 * in the file. It cannot touch the Durable Object counters production
 * uses, because those live in the object, not in this map. */
export function resetMemoryBudgetsForTests(): void {
  memoryCounters.clear();
  memoryRateLimits.clear();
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
  if (status.used + amount > status.limit) return { allowed: false, status };
  if (workspaceId === ACCOUNT_BUDGET_ID) return { allowed: true, status };
  const account = await getBudgetStatus(env, ACCOUNT_BUDGET_ID, name, now);
  return { allowed: account.used + amount <= account.limit, status };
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

// ---------------------------------------------------------------------------
// Rate limits
//
// Daily budgets stop SearchMesh spending more than the Free plan allows,
// but they do not stop one caller spending the whole day's allowance in a
// few minutes, which is exactly what the public sample search invites: it
// needs no account and a hybrid search runs Workers AI. These fixed-window
// limits are the fairness layer under the budgets. One BudgetCounter
// object holds every window, keyed by a hashed caller id, so no raw IP
// address is ever stored. Without the binding (unit tests, local dev) an
// in-memory map keeps the same math per isolate.
// ---------------------------------------------------------------------------

const memoryRateLimits = new Map<string, number>();

/** A stable, non-reversible caller key for an IP address. */
export async function clientRateKey(env: Env, request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const digest = await sha256Hex(`${env.SESSION_SECRET ?? "searchmesh"}:${ip}`);
  return `ip:${digest.slice(0, 32)}`;
}

/**
 * Count one call against `key` in the current window and throw a 429 when
 * the window is full. Fails open if the counter object errors: a broken
 * rate limiter should not take search down with it, and the daily budgets
 * still bound the total.
 */
export async function enforceRateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSeconds: number,
  now = new Date(),
): Promise<void> {
  const windowStart = Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds;
  const bucket = `${key}:${windowSeconds}:${windowStart}`;
  let count: number | null = null;
  const ns = env.BUDGET_COUNTER;
  if (ns) {
    try {
      const stub = ns.get(ns.idFromName("rate-limits"));
      const res = await stub.fetch(new Request("http://budget-counter/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "rate_limit", key: bucket, windowStart }),
      }));
      if (res.ok) count = ((await res.json()) as { count?: number }).count ?? null;
    } catch {
      count = null;
    }
  }
  if (count === null) {
    count = (memoryRateLimits.get(bucket) ?? 0) + 1;
    memoryRateLimits.set(bucket, count);
    if (memoryRateLimits.size > 5000) memoryRateLimits.clear();
  }
  if (count > limit) {
    throw new ApiError(429, "rate_limited", "Too many requests, please slow down and try again shortly");
  }
}
