// SearchMesh API Worker (phase 1).
// Hono serves GET /health and the API under /api/*. Anything else falls
// through to the static assets binding (wrangler [assets] serves the web
// app from apps/web/public); the app never intercepts asset paths.
// The D1 database_id in wrangler.toml is a placeholder for local dev and
// MUST be replaced with the real D1 id before a remote deploy.

import { Hono } from "hono";
import { VERSION, type Env } from "./env";
import { ApiError } from "./lib/errors";
import { budgetHeaders, getBudgets, nextResetAt, recordUsage } from "./lib/budget";
import { processIngestDocuments, type IngestQueueMessage } from "./lib/ingest";
import {
  processCrawlMessage,
  refillCrawlQueue,
  type CrawlQueueMessage,
} from "./lib/crawl";
import authRoutes from "./routes/auth";
import workspacesRoutes from "./routes/workspaces";
import collectionsRoutes from "./routes/collections";
import ingestRoutes from "./routes/ingest";
import jobsRoutes from "./routes/jobs";
import searchRoutes from "./routes/search";
import budgetsRoutes from "./routes/budgets";
import documentsRoutes from "./routes/documents";
import auditRoutes from "./routes/audit";
import crawlRoutes from "./routes/crawl";
import tokensRoutes from "./routes/tokens";
import mcpRoutes from "./routes/mcp";

export { BudgetCounter } from "./do/BudgetCounter";
export { McpSession } from "./do/McpSession";

export const app = new Hono<{ Bindings: Env }>();

// Budget headers on every response, plus the advisory worker_requests
// counter. The headers are set after the route runs, from the workspace in
// the path when there is one; routes without a workspace get the reset time
// only. A budget lookup failure never breaks the response.
app.use("*", async (c, next) => {
  await next();
  try {
    const url = new URL(c.req.url);
    const match = url.pathname.match(/^\/api\/workspaces\/([^/]+)/);
    if (match) {
      const workspaceId = decodeURIComponent(match[1]);
      void recordUsage(c.env, workspaceId, "worker_requests", 1).catch(() => undefined);
      const budgets = await getBudgets(c.env, workspaceId);
      for (const [name, value] of Object.entries(budgetHeaders(budgets))) {
        c.header(name, value);
      }
    } else {
      c.header("X-SearchMesh-Reset-At", nextResetAt(new Date()));
    }
  } catch {
    // Budget headers are best effort.
  }
});

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return new Response(
      JSON.stringify({ error: { code: err.code, message: err.message } }),
      { status: err.status, headers: { "content-type": "application/json" } },
    );
  }
  console.error(err);
  return c.json(
    { error: { code: "internal_error", message: "Internal server error" } },
    500,
  );
});

app.notFound((c) => {
  return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
});

app.get("/health", (c) => {
  return c.json({ ok: true, version: VERSION });
});

app.route("/api/auth", authRoutes);
app.route("/api/workspaces", workspacesRoutes);
app.route("/", collectionsRoutes);
app.route("/", ingestRoutes);
app.route("/", jobsRoutes);
app.route("/", searchRoutes);
app.route("/", budgetsRoutes);
app.route("/", documentsRoutes);
app.route("/", auditRoutes);
app.route("/", crawlRoutes);
app.route("/", tokensRoutes);
app.route("/", mcpRoutes);

// Static app fallback: anything that is not /health or /api/* is served
// from the assets binding. Unknown /api/* paths stay JSON 404s.
app.all("*", async (c) => {
  const url = new URL(c.req.url);
  if (url.pathname.startsWith("/api/")) {
    return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
  }
  const assets = (c.env as Env).ASSETS;
  if (assets) {
    return assets.fetch(c.req.raw);
  }
  return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
});

async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    if (batch.queue === "searchmesh-ingest") {
      const body = message.body as IngestQueueMessage;
      await processIngestDocuments(env, {
        workspaceId: body.workspaceId,
        collectionId: body.collectionId,
        jobId: body.jobId,
        documents: body.documents,
        ownerUserId: body.ownerUserId ?? null,
      });
    } else if (batch.queue === "searchmesh-crawl") {
      const body = message.body as CrawlQueueMessage;
      const outcome = await processCrawlMessage(env, body);
      console.log(`Crawl ${body.url} in ${body.workspaceId}: ${outcome}`);
    } else {
      console.log(`Ignoring queue message for ${batch.queue}`);
    }
  }
}

/**
 * Daily Cron refill (phase 4): queue messages expire after 24h on the
 * Free plan, so a stalled crawl is resumed from the frontier table, which
 * is the source of truth. The trigger is in wrangler.toml [triggers].
 */
async function handleScheduled(
  _event: ScheduledEvent,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const sent = await refillCrawlQueue(env);
  console.log(`Crawl queue refill sent ${sent} messages`);
}

export default {
  fetch: app.fetch,
  queue: handleQueue,
  scheduled: handleScheduled,
};
