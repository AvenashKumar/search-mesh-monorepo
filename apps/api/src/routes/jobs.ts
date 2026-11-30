// Job routes.
//   GET /api/workspaces/:id/jobs           -> newest first, limit 50
//   GET /api/workspaces/:id/jobs/:jobId

import { Hono } from "hono";
import type { Env } from "../env";
import { notFound } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead } from "../lib/access";
import { getJob } from "../lib/ingest";
import type { JobRow } from "../lib/db";

const jobs = new Hono<{ Bindings: Env }>();

function publicJob(job: JobRow): Record<string, unknown> {
  return {
    id: job.id,
    status: job.status,
    total_chunks: job.total_chunks,
    done_chunks: job.done_chunks,
    error: job.error,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

jobs.get("/api/workspaces/:id/jobs", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const result = await c.env.DB.prepare(
    `SELECT id, workspace_id, collection_id, status, total_chunks, done_chunks,
            error, created_at, updated_at
     FROM jobs WHERE workspace_id = ?
     ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(workspaceId)
    .all<JobRow>();
  return c.json({ jobs: (result.results ?? []).map(publicJob) });
});

jobs.get("/api/workspaces/:id/jobs/:jobId", async (c) => {
  const workspaceId = c.req.param("id");
  const jobId = c.req.param("jobId");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const job = await getJob(c.env.DB, workspaceId, jobId);
  if (!job) throw notFound("Job not found");
  return c.json({ job: publicJob(job) });
});

export default jobs;
