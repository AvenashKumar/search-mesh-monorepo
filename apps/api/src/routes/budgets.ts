// Budgets route.
//   GET /api/workspaces/:id/budgets

import { Hono } from "hono";
import type { Env } from "../env";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead, SAMPLE_WORKSPACE_ID } from "../lib/access";
import { ensureSampleWorkspace } from "../lib/seed";
import { getBudgets } from "../lib/budget";

const budgets = new Hono<{ Bindings: Env }>();

budgets.get("/api/workspaces/:id/budgets", async (c) => {
  const workspaceId = c.req.param("id");
  if (workspaceId === SAMPLE_WORKSPACE_ID) {
    await ensureSampleWorkspace(c.env);
  }
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const list = await getBudgets(c.env, workspaceId);
  return c.json({ budgets: list });
});

export default budgets;
