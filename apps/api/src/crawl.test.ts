// Crawler integration tests against a real local D1 (Miniflare).
// The crawl runs with a fake fetch that serves canned HTML, so no real
// site is fetched. HTMLRewriter is available here (workerd), unlike in
// plain node vitest.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import type { Env } from "./env";
import {
  extractTextAndLinks,
  processCrawlMessage,
  startCrawl,
  type CrawlQueueMessage,
} from "./lib/crawl";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

let mf: Miniflare;
let db: D1Database;

async function applyMigration(database: D1Database): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const withoutComments = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    for (const raw of withoutComments.split(";")) {
      const statement = raw.trim();
      if (statement.length === 0) continue;
      await database.prepare(statement).run();
    }
  }
}

async function insertWorkspace(database: D1Database, id: string, name: string): Promise<void> {
  await database
    .prepare("INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, "system", Date.now())
    .run();
  await database
    .prepare("INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)")
    .bind(`${id}-col`, id, `${name} collection`, Date.now())
    .run();
}

// Canned site: a home page linking to two pages, one of them disallowed
// by robots.txt, plus a sitemap.
const SITE: Record<string, { status: number; contentType: string; body: string }> = {
  "https://example.com/robots.txt": {
    status: 200,
    contentType: "text/plain",
    body: "User-agent: *\nDisallow: /secret\n",
  },
  "https://example.com/": {
    status: 200,
    contentType: "text/html",
    body: `<html><head><title>Home Page</title><script>var x = 1;</script></head>
      <body><h1>Welcome to Example</h1><p>This is the home page text.</p>
      <a href="/about">About us</a>
      <a href="/secret">Secret page</a>
      <a href="https://other.com/outside">Outside</a></body></html>`,
  },
  "https://example.com/about": {
    status: 200,
    contentType: "text/html",
    body: `<html><head><title>About Us</title></head>
      <body><h1>About</h1><p>We make example things.</p></body></html>`,
  },
  "https://example.com/secret": {
    status: 200,
    contentType: "text/html",
    body: `<html><body><p>Top secret content.</p></body></html>`,
  },
};

function fakeFetch(url: string): Promise<Response> {
  const entry = SITE[url];
  if (!entry) {
    return Promise.resolve(new Response("Not found", { status: 404 }));
  }
  return Promise.resolve(
    new Response(entry.body, {
      status: entry.status,
      headers: { "content-type": entry.contentType },
    }),
  );
}

const sentMessages: CrawlQueueMessage[] = [];

function makeEnv(): Env {
  return {
    DB: db,
    BUDGET_COUNTER: undefined as unknown as DurableObjectNamespace,
    MCP_SESSION: undefined as unknown as DurableObjectNamespace,
    INGEST_QUEUE: undefined as unknown as Queue<unknown>,
    CRAWL_QUEUE: {
      send: async (msg: unknown) => {
        sentMessages.push(msg as CrawlQueueMessage);
      },
    } as unknown as Queue<unknown>,
    VECTORS: undefined as unknown as VectorizeIndex,
    ORIGINALS: undefined as unknown as R2Bucket,
    AI: undefined as unknown as Ai,
    ASSETS: undefined as unknown as Fetcher,
  };
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: { DB: "searchmesh-crawl-test" },
    }),
  );
  db = await mf.getD1Database("DB");
  await applyMigration(db);
  await insertWorkspace(db, "ws-a", "Workspace A");
  await insertWorkspace(db, "ws-b", "Workspace B");
});

afterAll(async () => {
  await mf.dispose();
});

describe("extractTextAndLinks", () => {
  it("extracts the title and visible text, skipping script and head", async () => {
    const html = `<html><head><title>Home Page</title><script>var x = 1;</script>
      <style>.a { color: red; }</style></head>
      <body><h1>Welcome</h1><p>Body text here.</p></body></html>`;
    const { text, title, links } = await extractTextAndLinks(html, "https://example.com/");
    expect(title).toBe("Home Page");
    expect(text).toContain("Welcome");
    expect(text).toContain("Body text here.");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("color: red");
    expect(links).toEqual([]);
  });

  it("collects same-origin links and drops outside ones", async () => {
    const html = `<html><body>
      <a href="/about">About</a>
      <a href="https://example.com/contact">Contact</a>
      <a href="https://other.com/x">Outside</a>
      <a href="mailto:a@example.com">Mail</a>
    </body></html>`;
    const { links } = await extractTextAndLinks(html, "https://example.com/");
    expect(links).toEqual([
      "https://example.com/about",
      "https://example.com/contact",
    ]);
  });
});

describe("crawl flow", () => {
  it("crawls the seed page, indexes it, and follows same-origin links", async () => {
    const env = makeEnv();
    sentMessages.length = 0;
    const site = await startCrawl(env, "ws-a", "ws-a-col", {
      seed_url: "https://example.com/",
      max_depth: 2,
      max_pages: 10,
    });
    expect(site.status).toBe("running");
    expect(site.seed_url).toBe("https://example.com/");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].url).toBe("https://example.com/");

    const outcome = await processCrawlMessage(env, sentMessages[0], fakeFetch as unknown as typeof fetch);
    expect(outcome).toBe("crawled");

    // The home page is now a document with searchable chunks.
    const docs = await db
      .prepare("SELECT id, title, source FROM documents WHERE workspace_id = ? AND source = ?")
      .bind("ws-a", "https://example.com/")
      .all<{ id: string; title: string; source: string }>();
    expect(docs.results).toHaveLength(1);
    expect(docs.results?.[0].title).toBe("Home Page");
    const chunks = await db
      .prepare("SELECT text FROM chunks WHERE workspace_id = ? AND document_id = ?")
      .bind("ws-a", docs.results?.[0].id)
      .all<{ text: string }>();
    expect((chunks.results ?? []).length).toBeGreaterThan(0);
    expect((chunks.results ?? [])[0].text).toContain("Welcome to Example");

    // The about link was enqueued, the secret link was enqueued too
    // (robots is checked when the page is fetched, not when queued),
    // and the outside link was not.
    const frontier = await db
      .prepare("SELECT url, status FROM crawl_frontier WHERE workspace_id = ? ORDER BY url")
      .bind("ws-a")
      .all<{ url: string; status: string }>();
    const urls = (frontier.results ?? []).map((r) => r.url);
    expect(urls).toContain("https://example.com/about");
    expect(urls).toContain("https://example.com/secret");
    expect(urls).not.toContain("https://other.com/outside");

    // Crawl the about page next.
    const aboutMsg = sentMessages.find((m) => m.url === "https://example.com/about");
    expect(aboutMsg).toBeDefined();
    const aboutOutcome = await processCrawlMessage(env, aboutMsg!, fakeFetch as unknown as typeof fetch);
    expect(aboutOutcome).toBe("crawled");
    const aboutDocs = await db
      .prepare("SELECT title FROM documents WHERE workspace_id = ? AND source = ?")
      .bind("ws-a", "https://example.com/about")
      .all<{ title: string }>();
    expect(aboutDocs.results?.[0].title).toBe("About Us");
  });

  it("refuses a robots-disallowed page", async () => {
    const env = makeEnv();
    sentMessages.length = 0;
    const site = await startCrawl(env, "ws-a", "ws-a-col", {
      seed_url: "https://example.com/secret",
      max_depth: 0,
      max_pages: 10,
    });
    const outcome = await processCrawlMessage(env, sentMessages[0], fakeFetch as unknown as typeof fetch);
    expect(outcome).toBe("robots-disallowed");
    const docs = await db
      .prepare("SELECT id FROM documents WHERE workspace_id = ? AND source = ?")
      .bind("ws-a", "https://example.com/secret")
      .all<{ id: string }>();
    expect(docs.results).toHaveLength(0);
    void site;
  });

  it("skips an unchanged page on re-crawl (content hash)", async () => {
    const env = makeEnv();
    sentMessages.length = 0;
    const site = await startCrawl(env, "ws-a", "ws-a-col", {
      seed_url: "https://example.com/about",
      max_depth: 0,
      max_pages: 10,
    });
    const first = await processCrawlMessage(env, sentMessages[0], fakeFetch as unknown as typeof fetch);
    expect(first).toBe("crawled");
    // Re-queue the same URL as pending and re-open the site, as a
    // re-crawl would, then crawl it again.
    await db
      .prepare("UPDATE crawl_frontier SET status = 'pending' WHERE workspace_id = ? AND site_id = ? AND url = ?")
      .bind("ws-a", site.id, "https://example.com/about")
      .run();
    await db
      .prepare("UPDATE crawl_sites SET status = 'running' WHERE id = ?")
      .bind(site.id)
      .run();
    const second = await processCrawlMessage(
      env,
      { siteId: site.id, workspaceId: "ws-a", collectionId: "ws-a-col", url: "https://example.com/about", depth: 0 },
      fakeFetch as unknown as typeof fetch,
    );
    expect(second).toBe("unchanged");
    // Still exactly one document for that URL.
    const docs = await db
      .prepare("SELECT id FROM documents WHERE workspace_id = ? AND source = ?")
      .bind("ws-a", "https://example.com/about")
      .all<{ id: string }>();
    expect(docs.results).toHaveLength(1);
  });

  it("keeps crawls isolated between workspaces", async () => {
    const env = makeEnv();
    const countA = await db
      .prepare("SELECT COUNT(*) AS n FROM documents WHERE workspace_id = ?")
      .bind("ws-a")
      .first<{ n: number }>();
    const countB = await db
      .prepare("SELECT COUNT(*) AS n FROM documents WHERE workspace_id = ?")
      .bind("ws-b")
      .first<{ n: number }>();
    expect(countA?.n).toBeGreaterThan(0);
    expect(countB?.n).toBe(0);
    // A search in ws-b never returns ws-a chunks: the frontier and the
    // documents are both keyed by workspace_id.
    const frontierB = await db
      .prepare("SELECT url FROM crawl_frontier WHERE workspace_id = ?")
      .bind("ws-b")
      .all<{ url: string }>();
    expect(frontierB.results).toHaveLength(0);
  });
});
