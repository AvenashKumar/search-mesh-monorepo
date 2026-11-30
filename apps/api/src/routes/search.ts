// Search route.
//   GET /api/workspaces/:id/search?q=<query>&limit=10&offset=0&strategy=keyword
// Phase 1 serves keyword only. strategy=adaptive behaves as keyword and
// says so in the explain object; semantic and hybrid return 400
// unsupported_strategy until phase 2.

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead, SAMPLE_WORKSPACE_ID } from "../lib/access";
import { ensureSampleWorkspace } from "../lib/seed";
import { keywordSearch } from "../lib/search";

const search = new Hono<{ Bindings: Env }>();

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
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  const strategy = c.req.query("strategy") ?? "keyword";
  if (strategy !== "keyword" && strategy !== "adaptive") {
    throw badRequest(
      "unsupported_strategy",
      `Search strategy "${strategy}" is not available in phase 1 (keyword only); it arrives in phase 2`,
    );
  }
  const outcome = await keywordSearch(c.env, workspaceId, q, limit, offset, {
    strategy,
    userId: user?.id ?? null,
  });
  return c.json(outcome);
});

export default search;
