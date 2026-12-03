// Collection routes.
//   POST /api/workspaces/:id/collections
//   GET  /api/workspaces/:id/collections

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead, requireWorkspaceWrite } from "../lib/access";
import { newId, nowMs, type CollectionRow } from "../lib/db";
import { logAudit } from "../lib/audit";

const collections = new Hono<{ Bindings: Env }>();

function publicCollection(row: CollectionRow): CollectionRow {
  return { id: row.id, workspace_id: row.workspace_id, name: row.name, created_at: row.created_at };
}

collections.post("/api/workspaces/:id/collections", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceWrite(c.env, workspaceId, user);
  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  if (!body || typeof body.name !== "string" || body.name.trim().length === 0) {
    throw badRequest("validation_error", "name is required");
  }
  if (body.name.length > 200) {
    throw badRequest("validation_error", "name must be at most 200 characters");
  }
  const now = nowMs();
  const row: CollectionRow = {
    id: newId(),
    workspace_id: workspaceId,
    name: body.name.trim(),
    created_at: now,
  };
  await c.env.DB.prepare(
    "INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(row.id, row.workspace_id, row.name, row.created_at)
    .run();
  await logAudit(c.env, workspaceId, user?.id ?? null, "collection.create", row.id, row.name);
  return c.json({ collection: publicCollection(row) }, 201);
});

collections.get("/api/workspaces/:id/collections", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const result = await c.env.DB.prepare(
    "SELECT id, workspace_id, name, created_at FROM collections WHERE workspace_id = ? ORDER BY created_at ASC",
  )
    .bind(workspaceId)
    .all<CollectionRow>();
  return c.json({ collections: (result.results ?? []).map(publicCollection) });
});

export default collections;
