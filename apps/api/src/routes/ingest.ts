// Ingest route.
//   POST /api/workspaces/:id/ingest -> 202 { job }
// Small uploads (under 50 chunks) are processed inline before the response
// returns, so the returned job may already be done. Larger uploads go to
// the ingest queue and stay queued until the consumer processes them.

import { Hono } from "hono";
import type { Env } from "../env";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceWrite } from "../lib/access";
import { getCollection } from "../lib/db";
import { badRequest } from "../lib/errors";
import { handleIngest } from "../lib/ingest";
import { enforceRateLimit } from "../lib/budget";

const ingest = new Hono<{ Bindings: Env }>();

function publicJob(job: {
  id: string;
  workspace_id: string;
  status: string;
  total_chunks: number;
  done_chunks: number;
  created_at: number;
}): Record<string, unknown> {
  return {
    id: job.id,
    workspace_id: job.workspace_id,
    status: job.status,
    total_chunks: job.total_chunks,
    done_chunks: job.done_chunks,
    created_at: job.created_at,
  };
}

ingest.post("/api/workspaces/:id/ingest", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceWrite(c.env, workspaceId, user);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    throw badRequest("validation_error", "Request body must be a JSON object");
  }
  const collectionId = (body as { collection_id?: unknown }).collection_id;
  if (typeof collectionId !== "string" || collectionId.length === 0) {
    throw badRequest("validation_error", "collection_id is required");
  }
  const collection = await getCollection(c.env.DB, workspaceId, collectionId);
  if (!collection) {
    throw badRequest("validation_error", "collection_id does not exist in this workspace");
  }
  if (user) await enforceRateLimit(c.env, `ingest:${user.id}`, 300, 3600);
  const job = await handleIngest(
    c.env,
    workspaceId,
    collectionId,
    body,
    user?.id ?? null,
  );
  return c.json({ job: publicJob(job) }, 202);
});

export default ingest;
