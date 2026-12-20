// MCP server tests, phase 6, against a real local D1 (Miniflare).
// Proves token auth, workspace isolation, ACL denial shape, revocation,
// expiry, audit logging, and the keyword fallback when neurons run out.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "./index";
import type { Env } from "./env";
import { createSessionValue } from "./lib/auth";
import { recordUsage, resetMemoryBudgetsForTests } from "./lib/budget";
import {
  contentHashForDocument,
  insertDocumentWithChunks,
} from "./lib/ingest";
import {
  authenticateApiToken,
  createApiToken,
  generateApiToken,
  hashApiToken,
  isTokenUsable,
  type ApiTokenRow,
} from "./lib/tokens";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);
const TEST_SESSION_SECRET = "test-secret-for-phase6";

let mf: Miniflare;
let db: D1Database;
let sharedDocA = "";
let privateDocA = "";
let docB = "";

async function applyMigrations(database: D1Database): Promise<void> {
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
      if (statement.length > 0) await database.prepare(statement).run();
    }
  }
}

async function insertUser(id: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO users (id, provider, provider_user_id, name, email, created_at) VALUES (?, 'google', ?, ?, ?, ?)",
    )
    .bind(id, `google-${id}`, id, `${id}@example.invalid`, Date.now())
    .run();
}

async function insertWorkspace(
  id: string,
  ownerUserId: string,
  collectionName: string,
): Promise<void> {
  await db
    .prepare("INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, id, ownerUserId, Date.now())
    .run();
  await db
    .prepare("INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)")
    .bind(`${id}-col`, id, collectionName, Date.now())
    .run();
}

async function insertDoc(
  workspaceId: string,
  title: string,
  text: string,
  ownerUserId: string | null,
  extraChunk?: string,
): Promise<string> {
  const doc = {
    title,
    source: `${title}.md`,
    chunks: [
      { text, ord: 0 },
      ...(extraChunk ? [{ text: extraChunk, ord: 1 }] : []),
    ],
  };
  const inserted = await insertDocumentWithChunks(
    db,
    workspaceId,
    `${workspaceId}-col`,
    doc,
    await contentHashForDocument(doc),
    ownerUserId,
  );
  return inserted.documentId;
}

function fakeEnv(extra: Partial<Env> = {}): Env {
  return { DB: db, SESSION_SECRET: TEST_SESSION_SECRET, ...extra } as Env;
}

async function authedRequest(
  requestPath: string,
  userId: string,
  init: RequestInit = {},
): Promise<Response> {
  const cookie = await createSessionValue(TEST_SESSION_SECRET, userId);
  return app.request(
    `https://search.avenash-kumar.com${requestPath}`,
    {
      ...init,
      headers: {
        cookie: `sm_session=${cookie}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    },
    fakeEnv(),
  );
}

async function createTokenViaApi(
  workspaceId: string,
  userId: string,
  body: Record<string, unknown> = {},
): Promise<{ token: string; api_token: { id: string; token_hint: string } }> {
  const res = await authedRequest(`/api/workspaces/${workspaceId}/tokens`, userId, {
    method: "POST",
    body: JSON.stringify({ name: "Test MCP token", ...body }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    token: string;
    api_token: { id: string; token_hint: string };
  };
}

async function mcpRequest(
  token: string | null,
  body: unknown,
  env: Env = fakeEnv(),
): Promise<Response> {
  return app.request(
    "https://search.avenash-kumar.com/mcp",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  env: Env = fakeEnv(),
): Promise<{
  isError: boolean;
  structuredContent: Record<string, unknown>;
}> {
  const res = await mcpRequest(
    token,
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name, arguments: args },
    },
    env,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: {
      isError: boolean;
      structuredContent: Record<string, unknown>;
    };
  };
  return body.result;
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: { DB: "searchmesh-mcp-test" },
    }),
  );
  db = await mf.getD1Database("DB");
  await applyMigrations(db);

  await insertUser("u-a");
  await insertUser("u-b");
  await insertUser("u-c");
  await insertWorkspace("ws-a", "u-a", "Alpha collection");
  await insertWorkspace("ws-b", "u-c", "Beta collection");
  await insertWorkspace("ws-budget", "u-a", "Budget collection");
  await db
    .prepare("INSERT INTO memberships (workspace_id, user_id, role) VALUES ('ws-a', 'u-b', 'member')")
    .run();

  sharedDocA = await insertDoc(
    "ws-a",
    "Shared alpha",
    "alphaunique shared notes for workspace A",
    null,
    "second alpha chunk with more detail",
  );
  privateDocA = await insertDoc(
    "ws-a",
    "Private alpha",
    "privatealpha notes only for user A",
    "u-a",
  );
  docB = await insertDoc(
    "ws-b",
    "Beta notes",
    "betaunique notes for workspace B",
    null,
  );
  await insertDoc(
    "ws-budget",
    "Budget notes",
    "budgetterm notes for fallback",
    null,
  );
}, 120_000);

afterAll(async () => {
  await mf.dispose();
});

describe("MCP API tokens", () => {
  it("generates prefixed random tokens and hashes them", async () => {
    const one = generateApiToken();
    const two = generateApiToken();
    expect(one).toMatch(/^sm_mcp_[A-Za-z0-9_-]+$/);
    expect(one).not.toBe(two);
    expect(await hashApiToken(one)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(one)).not.toContain(one);
  });

  it("treats revoked and expired tokens as unusable", () => {
    const base: ApiTokenRow = {
      id: "t1",
      workspace_id: "ws-a",
      user_id: "u-a",
      name: "Test",
      token_hash: "hash",
      token_last4: "1234",
      scope: "mcp:read",
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
      created_at: 1000,
    };
    expect(isTokenUsable(base, 2000)).toBe(true);
    expect(isTokenUsable({ ...base, revoked_at: 1500 }, 2000)).toBe(false);
    expect(isTokenUsable({ ...base, expires_at: 1500 }, 2000)).toBe(false);
    expect(isTokenUsable({ ...base, scope: "write" }, 2000)).toBe(false);
  });

  it("creates a token once, stores only its hash, and lists no secret", async () => {
    const created = await createTokenViaApi("ws-a", "u-a", {
      expires_in_days: 30,
    });
    expect(created.token).toMatch(/^sm_mcp_/);
    expect(created.api_token.token_hint).toContain(created.token.slice(-4));

    const row = await db
      .prepare("SELECT token_hash, scope, expires_at FROM api_tokens WHERE id = ?")
      .bind(created.api_token.id)
      .first<{ token_hash: string; scope: string; expires_at: number }>();
    expect(row?.token_hash).toBe(await hashApiToken(created.token));
    expect(row?.token_hash).not.toBe(created.token);
    expect(row?.scope).toBe("mcp:read");
    expect(row?.expires_at).toBeGreaterThan(Date.now());

    const listRes = await authedRequest("/api/workspaces/ws-a/tokens", "u-a");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      tokens: Record<string, unknown>[];
    };
    const listed = listBody.tokens.find((t) => t.id === created.api_token.id);
    expect(listed).toBeTruthy();
    expect(listed).not.toHaveProperty("token");
    expect(listed).not.toHaveProperty("token_hash");
  });

  it("rejects invalid expiry and non-member token creation", async () => {
    const badExpiry = await authedRequest("/api/workspaces/ws-a/tokens", "u-a", {
      method: "POST",
      body: JSON.stringify({ expires_in_days: 0 }),
    });
    expect(badExpiry.status).toBe(400);

    const nonMember = await authedRequest("/api/workspaces/ws-b/tokens", "u-a", {
      method: "POST",
      body: JSON.stringify({ name: "Nope" }),
    });
    expect(nonMember.status).toBe(404);
  });

  it("revoked and expired tokens fail authentication", async () => {
    const revoked = await createTokenViaApi("ws-a", "u-a");
    const revokeRes = await authedRequest(
      `/api/workspaces/ws-a/tokens/${revoked.api_token.id}`,
      "u-a",
      { method: "DELETE" },
    );
    expect(revokeRes.status).toBe(200);
    const revokedCall = await mcpRequest(revoked.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(revokedCall.status).toBe(401);

    const expired = await createApiToken(fakeEnv(), "ws-a", "u-a", "Expired", 1);
    const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
    expect(await authenticateApiToken(fakeEnv(), expired.token, future)).toBeNull();
  });

  it("removing workspace membership disables a token", async () => {
    const created = await createTokenViaApi("ws-a", "u-b");
    expect(await authenticateApiToken(fakeEnv(), created.token)).toBeTruthy();
    await db
      .prepare("DELETE FROM memberships WHERE workspace_id = 'ws-a' AND user_id = 'u-b'")
      .run();
    expect(await authenticateApiToken(fakeEnv(), created.token)).toBeNull();
    await db
      .prepare("INSERT INTO memberships (workspace_id, user_id, role) VALUES ('ws-a', 'u-b', 'member')")
      .run();
  });
});

describe("MCP protocol", () => {
  it("requires a token and answers initialize, ping, tools/list, and notifications", async () => {
    const noToken = await mcpRequest(null, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get("www-authenticate")).toContain("Bearer");

    const { token } = await createTokenViaApi("ws-a", "u-a");
    const initRes = await mcpRequest(token, {
      jsonrpc: "2.0",
      id: "init-1",
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as {
      id: string;
      result: {
        protocolVersion: string;
        capabilities: { tools: { listChanged: boolean } };
        serverInfo: { name: string; version: string };
      };
    };
    expect(init.id).toBe("init-1");
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities.tools.listChanged).toBe(false);
    expect(init.result.serverInfo).toEqual({
      name: "SearchMesh",
      version: "0.6.0",
    });

    const listRes = await mcpRequest(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const list = (await listRes.json()) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      "search_knowledge",
      "get_document",
      "list_collections",
      "get_document_chunks",
    ]);
    expect(list.result.tools.every((t) => t.annotations.readOnlyHint)).toBe(true);

    const notification = await mcpRequest(token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
  });

  it("returns sensible JSON-RPC errors", async () => {
    const { token } = await createTokenViaApi("ws-a", "u-a");

    const parse = await mcpRequest(token, "{not json");
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as { error: { code: number } }).error.code).toBe(-32700);

    const invalid = await mcpRequest(token, { jsonrpc: "1.0", id: 3, method: "ping" });
    expect(((await invalid.json()) as { error: { code: number } }).error.code).toBe(-32600);

    const missing = await mcpRequest(token, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/list",
    });
    expect(((await missing.json()) as { error: { code: number } }).error.code).toBe(-32601);

    const badParams = await mcpRequest(token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { arguments: {} },
    });
    expect(((await badParams.json()) as { error: { code: number } }).error.code).toBe(-32602);
  });
});

describe("MCP tools and isolation", () => {
  it("searches only the token workspace and respects document ACLs", async () => {
    const owner = await createTokenViaApi("ws-a", "u-a");
    const member = await createTokenViaApi("ws-a", "u-b");

    const alpha = await callTool(owner.token, "search_knowledge", {
      query: "alphaunique",
      strategy: "keyword",
    });
    expect(alpha.isError).toBe(false);
    expect(alpha.structuredContent.total).toBe(1);

    const beta = await callTool(owner.token, "search_knowledge", {
      query: "betaunique",
      strategy: "keyword",
    });
    expect(beta.structuredContent.total).toBe(0);
    expect(beta.structuredContent.results).toEqual([]);

    const privateForOwner = await callTool(owner.token, "search_knowledge", {
      query: "privatealpha",
      strategy: "keyword",
    });
    expect(privateForOwner.structuredContent.total).toBe(1);

    const privateForMember = await callTool(member.token, "search_knowledge", {
      query: "privatealpha",
      strategy: "keyword",
    });
    expect(privateForMember.structuredContent.total).toBe(0);
    expect(privateForMember.structuredContent.results).toEqual([]);
  });

  it("lists only the token workspace collections", async () => {
    const { token } = await createTokenViaApi("ws-a", "u-a");
    const result = await callTool(token, "list_collections");
    expect(result.isError).toBe(false);
    expect(result.structuredContent.workspace_id).toBe("ws-a");
    const collections = result.structuredContent.collections as {
      name: string;
      workspace_id: string;
    }[];
    expect(collections.map((c) => c.name)).toEqual(["Alpha collection"]);
    expect(collections.every((c) => c.workspace_id === "ws-a")).toBe(true);

    const widened = await callTool(token, "list_collections", {
      workspace_id: "ws-b",
    });
    expect(widened.isError).toBe(true);
    expect(widened.structuredContent.error).toBe("Workspace not found");
  });

  it("reads documents and chunks, with denied reads shaped like missing ones", async () => {
    const owner = await createTokenViaApi("ws-a", "u-a");
    const member = await createTokenViaApi("ws-a", "u-b");

    const doc = await callTool(owner.token, "get_document", {
      document_id: sharedDocA,
    });
    expect(doc.isError).toBe(false);
    expect(String(doc.structuredContent.text)).toContain("alphaunique");
    expect(doc.structuredContent.chunk_count).toBe(2);

    const chunks = await callTool(owner.token, "get_document_chunks", {
      document_id: sharedDocA,
      limit: 1,
      offset: 1,
    });
    expect(chunks.isError).toBe(false);
    expect(chunks.structuredContent.total_chunks).toBe(2);
    expect(
      (chunks.structuredContent.chunks as { text: string }[])[0].text,
    ).toContain("second alpha chunk");

    const foreign = await callTool(owner.token, "get_document", {
      document_id: docB,
    });
    const missing = await callTool(owner.token, "get_document", {
      document_id: "does-not-exist",
    });
    const aclDenied = await callTool(member.token, "get_document", {
      document_id: privateDocA,
    });
    for (const result of [foreign, missing, aclDenied]) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ error: "Document not found" });
    }
  });

  it("writes budget-checked audit entries for token and tool events", async () => {
    const { token } = await createTokenViaApi("ws-a", "u-a");
    await callTool(token, "list_collections");
    const rows = await db
      .prepare(
        `SELECT action, detail FROM audit_log
         WHERE workspace_id = 'ws-a'
           AND action IN ('api_token.create', 'mcp.tool_call')
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all<{ action: string; detail: string | null }>();
    const actions = (rows.results ?? []).map((r) => r.action);
    expect(actions).toContain("api_token.create");
    expect(actions).toContain("mcp.tool_call");
    expect(
      (rows.results ?? []).some(
        (r) => r.action === "mcp.tool_call" && r.detail === "list_collections:success",
      ),
    ).toBe(true);
  });

  it("falls back to keyword search when the neuron budget is exhausted", async () => {
    const { token } = await createTokenViaApi("ws-budget", "u-a");
    await recordUsage(fakeEnv(), "ws-budget", "neurons", 10000);
    const env = fakeEnv({
      AI: {
        run: async () => {
          throw new Error("AI must not be called when neurons are exhausted");
        },
      } as unknown as Ai,
      VECTORS: {
        query: async () => ({ matches: [], count: 0 }),
        upsert: async () => ({ ids: [], count: 0 }),
      } as unknown as VectorizeIndex,
    });
    const result = await callTool(
      token,
      "search_knowledge",
      { query: "budgetterm", strategy: "hybrid", rerank: true },
      env,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent.degraded).toBe(true);
    expect(result.structuredContent.mode).toBe("keyword");
    expect(String(result.structuredContent.reason)).toContain(
      "Semantic search paused until",
    );
    expect(result.structuredContent.total).toBe(1);
    resetMemoryBudgetsForTests();
  });
});
