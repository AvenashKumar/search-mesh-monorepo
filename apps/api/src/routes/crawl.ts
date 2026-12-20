// Crawl routes, phase 4.
//   POST /api/workspaces/:id/crawl          -> 202 { crawl }
//   GET  /api/workspaces/:id/crawl          -> newest first, limit 50
//   GET  /api/workspaces/:id/crawl/:crawlId -> one crawl with counters
// Starting a crawl needs write access; the sample workspace is read-only
// for everyone, so it cannot be crawled. Every read filters on the
// workspace in the D1 query itself, and a crawl in another workspace
// returns 404, never 403.

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest, notFound } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead, requireWorkspaceWrite } from "../lib/access";
import { getCollection } from "../lib/db";
import { startCrawl, type CrawlSiteRow } from "../lib/crawl";
import { enforceRateLimit } from "../lib/budget";

const crawl = new Hono<{ Bindings: Env }>();

function publicCrawl(site: CrawlSiteRow): Record<string, unknown> {
  return {
    id: site.id,
    workspace_id: site.workspace_id,
    collection_id: site.collection_id,
    seed_url: site.seed_url,
    max_depth: site.max_depth,
    max_pages: site.max_pages,
    respect_robots: site.respect_robots === 1,
    use_browser_rendering: site.use_browser_rendering === 1,
    status: site.status,
    pages_crawled: site.pages_crawled,
    pages_queued: site.pages_queued,
    pages_skipped: site.pages_skipped,
    pages_failed: site.pages_failed,
    error: site.error,
    created_at: site.created_at,
    updated_at: site.updated_at,
  };
}

const SITE_COLUMNS =
  "id, workspace_id, collection_id, seed_url, max_depth, max_pages, respect_robots, use_browser_rendering, status, pages_crawled, pages_queued, pages_skipped, pages_failed, robots_txt, error, created_at, updated_at";

crawl.post("/api/workspaces/:id/crawl", async (c) => {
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
  // Each crawl can queue up to a thousand fetches, so starts are limited
  // per person rather than only by the daily write budget.
  if (user) await enforceRateLimit(c.env, `crawl-start:${user.id}`, 10, 3600);
  const site = await startCrawl(c.env, workspaceId, collectionId, body);
  return c.json({ crawl: publicCrawl(site) }, 202);
});

crawl.get("/api/workspaces/:id/crawl", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const result = await c.env.DB.prepare(
    `SELECT ${SITE_COLUMNS} FROM crawl_sites WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(workspaceId)
    .all<CrawlSiteRow>();
  return c.json({ crawls: (result.results ?? []).map(publicCrawl) });
});

crawl.get("/api/workspaces/:id/crawl/:crawlId", async (c) => {
  const workspaceId = c.req.param("id");
  const crawlId = c.req.param("crawlId");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const site = await c.env.DB.prepare(
    `SELECT ${SITE_COLUMNS} FROM crawl_sites WHERE id = ? AND workspace_id = ?`,
  )
    .bind(crawlId, workspaceId)
    .first<CrawlSiteRow>();
  if (!site) throw notFound("Crawl not found");
  return c.json({ crawl: publicCrawl(site) });
});

export default crawl;
