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
// Security headers on everything, API and static app alike. The content
// security policy matches what the app actually loads: its own script and
// styles plus Google Fonts. Inline styles stay allowed because the app
// sets bar widths in style attributes; inline scripts do not, and the app
// has none.
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

app.use("*", async (c, next) => {
  // Cross-site request forgery, second layer. The session cookie is
  // SameSite=Lax, so a browser already withholds it from cross-site
  // writes; this refuses the write outright when a browser says it came
  // from another origin. Clients that send no Origin (curl, MCP bridges)
  // are not browsers and are unaffected. There is deliberately no CORS
  // anywhere in this API, so no other site can read a response either.
  const method = c.req.method;
  const origin = c.req.header("origin");
  if (origin && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    let same = false;
    try {
      same = new URL(origin).host === new URL(c.req.url).host;
    } catch {
      same = false;
    }
    if (!same) {
      return c.json({ error: { code: "origin_not_allowed", message: "Origin not allowed" } }, 403);
    }
  }
  await next();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
  try {
    const url = new URL(c.req.url);
    const match = url.pathname.match(/^\/api\/workspaces\/([^/]+)/);
    // Only for responses that got past the access check. A 401, 403, or
    // 404 here means the caller may not read this workspace (or it does
    // not exist), and the budget headers would still have told them how
    // much of its daily allowance was left, while the counter write let
    // anyone spend a workspace's request budget by naming it.
    const refused = [401, 403, 404].includes(c.res.status);
    if (match && !refused) {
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
