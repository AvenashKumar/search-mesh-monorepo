// Audit log route, phase 3.
//   GET /api/workspaces/:id/audit?limit=50
// Workspace-owner only. Anyone else gets a 404, never a 403, so the API
// never reveals that the workspace exists. Entries are newest first and
// carry actor, action, target, detail, and timestamp.

import { Hono } from "hono";
import type { Env } from "../env";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead } from "../lib/access";
import { requireWorkspaceOwner } from "../lib/acl";
import { listAuditEntries } from "../lib/audit";

const audit = new Hono<{ Bindings: Env }>();

audit.get("/api/workspaces/:id/audit", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  const ws = await requireWorkspaceRead(c.env, workspaceId, user);
  requireWorkspaceOwner(ws, user);
  const limitRaw = Number(c.req.query("limit") ?? "50");
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 50;
  const entries = await listAuditEntries(c.env.DB, workspaceId, limit);
  return c.json({
    audit: entries.map((e) => ({
      id: e.id,
      workspace_id: e.workspace_id,
      user_id: e.user_id,
      action: e.action,
      target_id: e.target_id,
      detail: e.detail,
      created_at: e.created_at,
    })),
  });
});

export default audit;
