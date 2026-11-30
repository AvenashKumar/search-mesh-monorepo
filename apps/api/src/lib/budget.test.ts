// Budget math tests: reset time, remaining, exhaustion -> 429.
// Uses the in-memory fallback (no BudgetCounter DO binding in tests).

import { describe, expect, it } from "vitest";
import {
  BUDGET_LIMITS,
  buildStatus,
  checkBudget,
  getBudgetStatus,
  nextResetAt,
  recordUsage,
  requireBudget,
  utcDay,
} from "./budget";
import type { Env } from "../env";
import { ApiError } from "./errors";

function fakeEnv(): Env {
  return {} as unknown as Env;
}

describe("nextResetAt", () => {
  it("is the next 00:00 UTC", () => {
    expect(nextResetAt(new Date("2026-11-30T10:00:00Z"))).toBe("2026-12-01T00:00:00.000Z");
    expect(nextResetAt(new Date("2026-11-30T23:59:59Z"))).toBe("2026-12-01T00:00:00.000Z");
    expect(nextResetAt(new Date("2026-12-31T12:00:00Z"))).toBe("2027-01-01T00:00:00.000Z");
  });

  it("utcDay keys counters by UTC date", () => {
    expect(utcDay(new Date("2026-11-30T23:30:00Z"))).toBe("2026-11-30");
    expect(utcDay(new Date("2026-12-01T00:30:00Z"))).toBe("2026-12-01");
  });
});

describe("buildStatus", () => {
  it("computes remaining and never goes negative", () => {
    const status = buildStatus("d1_writes", 89_999, new Date("2026-11-30T10:00:00Z"));
    expect(status.limit).toBe(90_000);
    expect(status.remaining).toBe(1);
    expect(status.reset_at).toBe("2026-12-01T00:00:00.000Z");
    const over = buildStatus("d1_writes", 100_000, new Date("2026-11-30T10:00:00Z"));
    expect(over.remaining).toBe(0);
  });

  it("uses the contract stop points, not the raw account caps", () => {
    expect(BUDGET_LIMITS.d1_reads).toBe(4_500_000);
    expect(BUDGET_LIMITS.d1_writes).toBe(90_000);
    expect(BUDGET_LIMITS.neurons).toBe(10_000);
    expect(BUDGET_LIMITS.worker_requests).toBe(100_000);
  });
});

describe("budget exhaustion (in-memory fallback)", () => {
  it("refuses work with a 429 naming the reset time", async () => {
    const env = fakeEnv();
    const ws = `ws-budget-${Date.now()}`;
    await recordUsage(env, ws, "d1_writes", 89_999);
    const before = await getBudgetStatus(env, ws, "d1_writes");
    expect(before.remaining).toBe(1);
    const fits = await checkBudget(env, ws, "d1_writes", 1);
    expect(fits.allowed).toBe(true);
    const tooMuch = await checkBudget(env, ws, "d1_writes", 2);
    expect(tooMuch.allowed).toBe(false);
    await expect(requireBudget(env, ws, "d1_writes", 2)).rejects.toMatchObject({
      status: 429,
      code: "budget_exceeded",
    });
    try {
      await requireBudget(env, ws, "d1_writes", 2);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).message).toContain("try again after");
      expect((err as ApiError).message).toContain("T00:00:00");
    }
    // One unit still fits after the refused request.
    await expect(requireBudget(env, ws, "d1_writes", 1)).resolves.toBeDefined();
  });

  it("tracks each budget independently per workspace", async () => {
    const env = fakeEnv();
    const ws = `ws-budget-iso-${Date.now()}`;
    await recordUsage(env, ws, "neurons", 5);
    const neurons = await getBudgetStatus(env, ws, "neurons");
    const reads = await getBudgetStatus(env, ws, "d1_reads");
    expect(neurons.used).toBe(5);
    expect(reads.used).toBe(0);
    const other = await getBudgetStatus(env, `${ws}-other`, "neurons");
    expect(other.used).toBe(0);
  });
});
