// Search route.
//   GET /api/workspaces/:id/search?q=<query>&limit=10&offset=0&strategy=keyword&rerank=true
// Phase 2 serves keyword, semantic, hybrid, and adaptive. strategy=adaptive
// is resolved by the rule-based router in lib/search.ts; strategy=hybrid
// (and adaptive routed to hybrid) reranks the fused top 20 by default,
// unless rerank=false is passed.

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead, SAMPLE_WORKSPACE_ID } from "../lib/access";
import { ensureSampleWorkspace } from "../lib/seed";
import { runSearch, type Strategy } from "../lib/search";
import { clientRateKey, enforceRateLimit } from "../lib/budget";

const search = new Hono<{ Bindings: Env }>();

const STRATEGIES: Strategy[] = ["keyword", "semantic", "hybrid", "adaptive"];

search.get("/api/workspaces/:id/search", async (c) => {
  const workspaceId = c.req.param("id");
  if (workspaceId === SAMPLE_WORKSPACE_ID) {
    await ensureSampleWorkspace(c.env);
  }
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const q = c.req.query("q");
  if (q === undefined || q.length === 0) {
    throw badRequest("validation_error", "q is required");
  }
  if (q.length > 500) {
    throw badRequest("validation_error", "q must be at most 500 characters");
  }
  const limitRaw = Number(c.req.query("limit") ?? "10");
  const offsetRaw = Number(c.req.query("offset") ?? "0");
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 10;
  // A deep OFFSET makes D1 walk every skipped row, so paging stops here.
  const offset = Number.isFinite(offsetRaw) ? Math.min(10_000, Math.max(0, Math.floor(offsetRaw))) : 0;
  const strategyRaw = c.req.query("strategy") ?? "keyword";
  if (!(STRATEGIES as string[]).includes(strategyRaw)) {
    throw badRequest(
      "unsupported_strategy",
      `Unknown search strategy "${strategyRaw}"; use keyword, semantic, hybrid, or adaptive`,
    );
  }
  const strategy = strategyRaw as Strategy;
  const rerankRaw = c.req.query("rerank");
  // Reranking defaults on for the fused paths (hybrid and adaptive), off
  // for keyword (nothing to rerank) and semantic unless requested. An
  // explicit rerank=true or rerank=false always wins.
  const rerank =
    rerankRaw === "true"
      ? true
      : rerankRaw === "false"
        ? false
        : strategy === "hybrid" || strategy === "adaptive";
  // The sample corpus needs no account and a hybrid search runs Workers
  // AI, so anonymous callers get a tighter window than signed-in ones.
  // The compare view fires four searches at once, which both allow easily.
  if (user) {
    await enforceRateLimit(c.env, `search:user:${user.id}`, 120, 60);
  } else {
    await enforceRateLimit(c.env, `search:${await clientRateKey(c.env, c.req.raw)}`, 30, 60);
  }
  const outcome = await runSearch(c.env, workspaceId, q, limit, offset, {
    strategy,
    rerank,
    userId: user?.id ?? null,
  });
  return c.json(outcome);
});

export default search;
