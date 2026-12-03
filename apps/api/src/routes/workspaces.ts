// Workspace routes.
//   POST /api/workspaces
//   GET  /api/workspaces
//   GET  /api/workspaces/:id

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireAuth, requireWorkspaceRead, SAMPLE_WORKSPACE_ID } from "../lib/access";
import { ensureSampleWorkspace } from "../lib/seed";
import { listUserWorkspaces, newId, nowMs } from "../lib/db";
import { logAudit } from "../lib/audit";

const workspaces = new Hono<{ Bindings: Env }>();

function publicWorkspace(w: { id: string; name: string; created_at: number }): {
  id: string;
  name: string;
  created_at: number;
} {
  return { id: w.id, name: w.name, created_at: w.created_at };
}

workspaces.post("/", async (c) => {
  const user = requireAuth(await getSessionUser(c.env, c.req.header("cookie") ?? null));
  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  if (!body || typeof body.name !== "string" || body.name.trim().length === 0) {
    throw badRequest("validation_error", "name is required");
  }
  if (body.name.length > 200) {
    throw badRequest("validation_error", "name must be at most 200 characters");
  }
  const now = nowMs();
  const ws = { id: newId(), name: body.name.trim(), owner_user_id: user.id, created_at: now };
  await c.env.DB.prepare(
    "INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(ws.id, ws.name, ws.owner_user_id, ws.created_at)
    .run();
  await c.env.DB.prepare(
    "INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')",
  )
    .bind(ws.id, user.id)
    .run();
  await logAudit(c.env, ws.id, user.id, "workspace.create", ws.id, ws.name);
  return c.json({ workspace: publicWorkspace(ws) }, 201);
});

workspaces.get("/", async (c) => {
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  if (!user) return c.json({ workspaces: [] });
  const list = await listUserWorkspaces(c.env.DB, user.id);
  return c.json({ workspaces: list.map(publicWorkspace) });
});

workspaces.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (id === SAMPLE_WORKSPACE_ID) {
    await ensureSampleWorkspace(c.env);
  }
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  const ws = await requireWorkspaceRead(c.env, id, user);
  return c.json({ workspace: publicWorkspace(ws) });
});

export default workspaces;
