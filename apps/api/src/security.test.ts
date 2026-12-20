// Security regression tests: which addresses the crawler may fetch, how
// redirects and oversize pages are handled, the account-wide budget
// counter, rate limits, browser-bound OAuth state, origin checks, and
// the MCP batch ceiling. Route-level cases run against a real local D1.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "./index";
import type { Env } from "./env";
import { fetchWithLimits, normalizeUrl } from "./lib/crawl";
import {
  checkBudget,
  enforceRateLimit,
  getBudgetStatus,
  recordUsage,
  resetMemoryBudgetsForTests,
} from "./lib/budget";
import { isValidPrincipal } from "./lib/acl";
import { validateIngestRequest } from "./lib/ingest";
import { buildFtsQuery } from "./lib/search";
import { createApiToken } from "./lib/tokens";
import { createSessionValue, signState } from "./lib/auth";
import { MCP_MAX_BATCH } from "./lib/mcp";

const SECRET = "test-session-secret.example.invalid";
const plainEnv = {} as unknown as Env;

describe("crawler address rules", () => {
  it("accepts ordinary public sites", () => {
    expect(normalizeUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeUrl("http://sub.example.co.uk/")).toBe("http://sub.example.co.uk/");
    expect(normalizeUrl("https://8.8.8.8/")).toBe("https://8.8.8.8/");
  });

  it("refuses private, loopback, and reserved addresses in any spelling", () => {
    const refused = [
      "http://127.0.0.1/", "http://0x7f.1/", "http://2130706433/",
      "http://0177.0.0.1/", "http://10.0.0.5/", "http://172.16.0.1/",
      "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/", "http://0.0.0.0/", "http://224.0.0.1/",
      "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fe80::1]/",
      "http://[fd00::1]/", "http://[ff02::1]/",
    ];
    for (const url of refused) expect(normalizeUrl(url), url).toBeNull();
  });

  it("refuses local names, credentials, odd ports, and SearchMesh itself", () => {
    const refused = [
      "http://localhost/", "http://foo.localhost/", "http://server.local/",
      "http://db.internal/", "http://intranet/", "https://user:pass@example.com/",
      "https://example.com:8443/", "http://example.com:22/",
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=x",
      "https://search.avenash-kumar.com./",
    ];
    for (const url of refused) expect(normalizeUrl(url), url).toBeNull();
  });
});

function stubFetch(pages: Record<string, () => Response>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const page = pages[url];
    if (!page) throw new Error(`no stub for ${url}`);
    return page();
  }) as typeof fetch;
}

describe("crawler fetching", () => {
  it("does not follow a redirect off the site or to a private address", async () => {
    const fetchFn = stubFetch({
      "https://example.com/away": () =>
        new Response(null, { status: 302, headers: { location: "https://other.example/" } }),
      "https://example.com/inward": () =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
    });
    expect(await fetchWithLimits("https://example.com/away", fetchFn)).toBeNull();
    expect(await fetchWithLimits("https://example.com/inward", fetchFn)).toBeNull();
  });

  it("follows an http to https upgrade and reports the final URL", async () => {
    const fetchFn = stubFetch({
      "http://example.com/": () =>
        new Response(null, { status: 301, headers: { location: "https://www.example.com/" } }),
      "https://www.example.com/": () =>
        new Response("<html>hi</html>", { headers: { "content-type": "text/html" } }),
    });
    const got = await fetchWithLimits("http://example.com/", fetchFn);
    expect(got?.url).toBe("https://www.example.com/");
    expect(got?.body).toContain("hi");
  });

  it("cuts off an oversize body even when content-length is absent", async () => {
    const fetchFn = stubFetch({
      "https://example.com/big": () =>
        new Response("x".repeat(5000), { headers: { "content-type": "text/html" } }),
    });
    expect(await fetchWithLimits("https://example.com/big", fetchFn, 5000, 1000)).toBeNull();
  });

  it("gives up on a redirect loop", async () => {
    const fetchFn = stubFetch({
      "https://example.com/loop": () =>
        new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }),
    });
    expect(await fetchWithLimits("https://example.com/loop", fetchFn)).toBeNull();
  });
});

describe("budgets and rate limits", () => {
  beforeEach(() => resetMemoryBudgetsForTests());

  it("a second workspace does not come with a second daily allowance", async () => {
    await recordUsage(plainEnv, "ws-one", "neurons", 10_000);
    expect((await getBudgetStatus(plainEnv, "ws-two", "neurons")).used).toBe(0);
    expect((await checkBudget(plainEnv, "ws-two", "neurons", 1)).allowed).toBe(false);
  });

  it("rate limits count per caller and refuse past the window", async () => {
    await enforceRateLimit(plainEnv, "search:ip:a", 2, 60);
    await enforceRateLimit(plainEnv, "search:ip:a", 2, 60);
    await expect(enforceRateLimit(plainEnv, "search:ip:a", 2, 60)).rejects.toMatchObject({
      status: 429, code: "rate_limited",
    });
    await expect(enforceRateLimit(plainEnv, "search:ip:b", 2, 60)).resolves.toBeUndefined();
  });
});

describe("input ceilings", () => {
  it("the anonymous principal can never be granted", () => {
    expect(isValidPrincipal("user:anonymous")).toBe(false);
    expect(isValidPrincipal("user:system")).toBe(false);
    expect(isValidPrincipal("workspace")).toBe(true);
  });

  it("ingest bounds titles, sources, and chunk order", () => {
    const body = (doc: Record<string, unknown>) => ({ collection_id: "c", documents: [doc] });
    const ok = { title: "t", source: "s", chunks: [{ text: "x", ord: 0 }] };
    expect(validateIngestRequest(body(ok)).ok).toBe(true);
    expect(validateIngestRequest(body({ ...ok, title: "t".repeat(501) })).ok).toBe(false);
    expect(validateIngestRequest(body({ ...ok, source: "s".repeat(2049) })).ok).toBe(false);
    expect(validateIngestRequest(body({ ...ok, chunks: [{ text: "x", ord: -1 }] })).ok).toBe(false);
    expect(validateIngestRequest(body({ ...ok, chunks: [{ text: "x", ord: "0" }] })).ok).toBe(false);
  });

  it("a search query cannot expand into hundreds of FTS terms", () => {
    const query = Array.from({ length: 200 }, (_, i) => `term${i}`).join(" ");
    expect(buildFtsQuery(query)?.split(" OR ")).toHaveLength(20);
  });
});

// ---------------------------------------------------------------------------
// Route level, against a local D1
// ---------------------------------------------------------------------------

let mf: Miniflare;
let db: D1Database;
const env = () =>
  ({
    DB: db,
    SESSION_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "test-client.example.invalid",
    GOOGLE_CLIENT_SECRET: "test-secret.example.invalid",
  }) as unknown as Env;

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true, script: "export default {}", d1Databases: { DB: "searchmesh-security" },
    }),
  );
  db = await mf.getD1Database("DB");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(path.join(dir, file), "utf8")
      .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    for (const raw of sql.split(";")) {
      if (raw.trim()) await db.prepare(raw.trim()).run();
    }
  }
  await db.prepare("INSERT INTO users (id, provider, provider_user_id, name, email, created_at) VALUES ('u-a','google','g-a','A','a@example.invalid',?)").bind(Date.now()).run();
  await db.prepare("INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES ('ws-private','Private','u-a',?)").bind(Date.now()).run();
  await db.prepare("INSERT INTO memberships (workspace_id, user_id, role) VALUES ('ws-private','u-a','owner')").run();
}, 120_000);

afterAll(async () => { await mf.dispose(); });

describe("routes", () => {
  beforeEach(() => resetMemoryBudgetsForTests());

  it("a refused workspace read carries no budget headers and spends nothing", async () => {
    await recordUsage(env(), "ws-private", "neurons", 1234);
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/ws-private/budgets", {}, env(),
    );
    expect([401, 404]).toContain(res.status);
    expect(res.headers.get("x-searchmesh-budget-neurons")).toBeNull();
    expect((await getBudgetStatus(env(), "ws-private", "worker_requests")).used).toBe(0);
  });

  it("sets security headers and refuses cross-site writes", async () => {
    const health = await app.request("https://search.avenash-kumar.com/health", {}, env());
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    const cookie = `sm_session=${await createSessionValue(SECRET, "u-a")}`;
    const cross = await app.request("https://search.avenash-kumar.com/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://elsewhere.example" },
      body: JSON.stringify({ name: "Nope" }),
    }, env());
    expect(cross.status).toBe(403);
    const same = await app.request("https://search.avenash-kumar.com/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://search.avenash-kumar.com" },
      body: JSON.stringify({ name: "Fine" }),
    }, env());
    expect(same.status).toBe(201);
  });

  it("the OAuth callback needs the state cookie from the same browser", async () => {
    const start = await app.request("https://search.avenash-kumar.com/api/auth/google", {}, env());
    expect(start.headers.get("set-cookie")).toContain("sm_oauth_state=");
    // A genuinely signed state, presented by a browser that never started
    // the sign-in, is still refused.
    const state = await signState(SECRET, "google");
    const res = await app.request(
      `https://search.avenash-kumar.com/api/auth/google/callback?code=x&state=${encodeURIComponent(state)}`,
      {}, env(),
    );
    expect(res.status).toBe(400);
  });

  it("anonymous sample search is rate limited per caller", async () => {
    const url = "https://search.avenash-kumar.com/api/workspaces/sample/search?q=BM25&strategy=keyword";
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    let last = 0;
    for (let i = 0; i < 31; i++) {
      last = (await app.request(url, { headers }, env())).status;
    }
    expect(last).toBe(429);
    const other = await app.request(url, { headers: { "cf-connecting-ip": "203.0.113.10" } }, env());
    expect(other.status).toBe(200);
  }, 60_000);

  it("an MCP batch has a ceiling", async () => {
    const { token } = await createApiToken(env(), "ws-private", "u-a", "test", 90);
    const batch = Array.from({ length: MCP_MAX_BATCH + 1 }, (_, i) => ({
      jsonrpc: "2.0", id: i, method: "ping",
    }));
    const res = await app.request("https://search.avenash-kumar.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(batch),
    }, env());
    expect(res.status).toBe(400);
  });
});
