// Workspace isolation proof against a real local D1 (Miniflare).
// Seeds two workspaces with overlapping terms and proves a search in one
// never returns the other's chunks, then exercises the public sample
// search route over HTTP.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "./index";
import type { Env } from "./env";
import { createSessionValue } from "./lib/auth";
import { aclExistsSql } from "./lib/acl";
import {
  CHUNK_DETAILS_SQL,
  SEARCH_COUNT_SQL,
  SEARCH_RESULTS_SQL,
  keywordSearch,
  runSearch,
} from "./lib/search";
import { recordUsage, resetMemoryBudgetsForTests } from "./lib/budget";
import { embedAndUpsertChunks, type ChunkToEmbed } from "./lib/embeddings";
import {
  contentHashForDocument,
  insertDocumentWithChunks,
} from "./lib/ingest";
import { ensureSampleWorkspace } from "./lib/seed";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

let mf: Miniflare;
let db: D1Database;

async function applyMigration(database: D1Database): Promise<void> {
  // Apply every migration in order, so the test D1 matches a deployed one.
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const withoutComments = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    // Miniflare's D1 exec() only handles single-line statements, so apply
    // each statement with prepare().run(), which handles multi-line DDL.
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

async function insertUser(database: D1Database, id: string, name: string): Promise<void> {
  await database
    .prepare("INSERT INTO users (id, provider, provider_user_id, name, email, created_at) VALUES (?, 'google', ?, ?, ?, ?)")
    .bind(id, `google-${id}`, name, `${id}@example.invalid`, Date.now())
    .run();
}

async function insertMembership(database: D1Database, workspaceId: string, userId: string): Promise<void> {
  await database
    .prepare("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'member')")
    .bind(workspaceId, userId)
    .run();
}

beforeAll(async () => {
  // Miniflare 5 takes the new workers-config schema; the v4 option shape
  // is converted with the bundled helper.
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: { DB: "searchmesh-test" },
    }),
  );
  db = await mf.getD1Database("DB");
  await applyMigration(db);
  await insertWorkspace(db, "ws-a", "Workspace A");
  await insertWorkspace(db, "ws-b", "Workspace B");
  const docA = {
    title: "Alpha notes",
    source: "a.md",
    chunks: [{ text: "uniquealpha term lives only in workspace A notes", ord: 0 }],
  };
  const docB = {
    title: "Beta notes",
    source: "b.md",
    chunks: [{ text: "uniquebeta term lives only in workspace B notes", ord: 0 }],
  };
  await insertDocumentWithChunks(db, "ws-a", "ws-a-col", docA, await contentHashForDocument(docA), null);
  await insertDocumentWithChunks(db, "ws-b", "ws-b-col", docB, await contentHashForDocument(docB), null);
  // Phase 3 fixtures: three users, memberships, a workspace owned by u-a,
  // and a private document in ws-a whose allow-list holds only its owner.
  await insertUser(db, "u-a", "User A");
  await insertUser(db, "u-b", "User B");
  await insertUser(db, "u-c", "User C");
  await insertMembership(db, "ws-a", "u-a");
  await insertMembership(db, "ws-a", "u-b");
  await insertMembership(db, "ws-b", "u-c");
  await db
    .prepare("INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)")
    .bind("ws-owned", "Workspace Owned", "u-a", Date.now())
    .run();
  await db
    .prepare("INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)")
    .bind("ws-owned-col", "ws-owned", "Owned collection", Date.now())
    .run();
  await insertMembership(db, "ws-owned", "u-b");
  const privateDoc = {
    title: "Private alpha notes",
    source: "private.md",
    chunks: [{ text: "privatealpha secret term only for the owner", ord: 0 }],
  };
  await insertDocumentWithChunks(db, "ws-a", "ws-a-col", privateDoc, await contentHashForDocument(privateDoc), "u-a");
  const ownedDoc = {
    title: "Owned notes",
    source: "owned.md",
    chunks: [{ text: "ownedterm only for the workspace owner", ord: 0 }],
  };
  await insertDocumentWithChunks(db, "ws-owned", "ws-owned-col", ownedDoc, await contentHashForDocument(ownedDoc), "u-a");
}, 120_000);

afterAll(async () => {
  await mf.dispose();
});

function fakeEnv(): Env {
  return { DB: db } as unknown as Env;
}

const TEST_SESSION_SECRET = "test-secret-for-phase3";

function fakeEnvWithSecret(): Env {
  return { DB: db, SESSION_SECRET: TEST_SESSION_SECRET } as unknown as Env;
}

async function authedRequest(
  path: string,
  userId: string,
  init: RequestInit = {},
): Promise<Response> {
  const cookie = await createSessionValue(TEST_SESSION_SECRET, userId);
  return app.request(
    `https://search.avenash-kumar.com${path}`,
    { ...init, headers: { cookie: `sm_session=${cookie}` } },
    fakeEnvWithSecret(),
  );
}

async function documentIdFor(workspaceId: string, title: string): Promise<string> {
  const row = await db
    .prepare("SELECT id FROM documents WHERE workspace_id = ? AND title = ?")
    .bind(workspaceId, title)
    .first<{ id: string }>();
  if (!row) throw new Error(`no document titled ${title} in ${workspaceId}`);
  return row.id;
}

// Stub Workers AI: every embedding is the same fixed 384-d vector, and the
// reranker returns the contexts in reverse order so a rerank is visible
// in the result order.
const FIXED_EMBEDDING = Array.from({ length: 384 }, () => 0.01);
function stubAi() {
  return {
    run: async (model: string, inputs: Record<string, unknown>) => {
      if (String(model).includes("reranker")) {
        const contexts = (inputs.contexts as unknown[]) ?? [];
        return {
          response: contexts.map((_, i) => ({
            id: contexts.length - 1 - i,
            score: 0.9 - i * 0.01,
          })),
        };
      }
      const text = inputs.text as string | string[] | undefined;
      const texts = Array.isArray(text) ? text : [text ?? ""];
      return { data: texts.map(() => [...FIXED_EMBEDDING]) };
    },
  };
}

// Stub Vectorize: query returns the given chunk ids as matches, upsert
// reports success. The query stub deliberately ignores the workspace
// filter, simulating a leaky index: the D1 re-check in search must still
// keep workspaces apart.
function stubVectors(matchIds: { id: string; score: number }[]) {
  return {
    query: async () => ({
      matches: matchIds.map((m) => ({ id: m.id, score: m.score, metadata: {} })),
      count: matchIds.length,
    }),
    upsert: async (vectors: { id: string }[]) => ({
      ids: vectors.map((v) => v.id),
      count: vectors.length,
    }),
  };
}

async function chunkIdsFor(database: D1Database, workspaceId: string): Promise<string[]> {
  const rows = await database
    .prepare("SELECT id FROM chunks WHERE workspace_id = ? ORDER BY created_at ASC")
    .bind(workspaceId)
    .all<{ id: string }>();
  return (rows.results ?? []).map((r) => r.id);
}

function fakeEnvWithStubs(matchIds: { id: string; score: number }[]): Env {
  return {
    DB: db,
    AI: stubAi(),
    VECTORS: stubVectors(matchIds),
  } as unknown as Env;
}

describe("workspace isolation (local D1)", () => {
  it("a search in workspace A never returns workspace B chunks", async () => {
    const inA = await keywordSearch(fakeEnv(), "ws-a", "uniquealpha", 10, 0, {
      strategy: "keyword",
      userId: null,
    });
    expect(inA.total).toBe(1);
    expect(inA.results[0].title).toBe("Alpha notes");

    const inB = await keywordSearch(fakeEnv(), "ws-b", "uniquealpha", 10, 0, {
      strategy: "keyword",
      userId: null,
    });
    expect(inB.total).toBe(0);
    expect(inB.results).toEqual([]);
  });

  it("is symmetric: workspace B terms stay in workspace B", async () => {
    const inB = await keywordSearch(fakeEnv(), "ws-b", "uniquebeta", 10, 0, {
      strategy: "keyword",
      userId: null,
    });
    expect(inB.total).toBe(1);
    const inA = await keywordSearch(fakeEnv(), "ws-a", "uniquebeta", 10, 0, {
      strategy: "keyword",
      userId: null,
    });
    expect(inA.total).toBe(0);
  });

  it("the public sample search works over HTTP without a session", async () => {
    const env = fakeEnv();
    await ensureSampleWorkspace(env);
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=bm25",
      {},
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      query: string;
      mode: string;
      total: number;
      results: { keyword_rank: number; semantic_rank: null; rrf_score: null; bm25: number }[];
    };
    expect(body.query).toBe("bm25");
    expect(body.mode).toBe("keyword");
    expect(body.total).toBeGreaterThan(0);
    expect(body.results[0].keyword_rank).toBe(1);
    expect(body.results[0].semantic_rank).toBeNull();
    expect(body.results[0].rrf_score).toBeNull();
    expect(typeof body.results[0].bm25).toBe("number");
  });

  it("searching a workspace that does not exist returns 404", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/nope/search?q=bm25",
      {},
      fakeEnv(),
    );
    expect(res.status).toBe(404);
  });

  it("semantic search never returns another workspace's chunks, even when the vector index leaks", async () => {
    // The stub Vectorize returns both workspaces' chunks for every query,
    // as if the metadata filter had failed. The D1 re-check must drop the
    // foreign chunk.
    const idsA = await chunkIdsFor(db, "ws-a");
    const idsB = await chunkIdsFor(db, "ws-b");
    const leaky = [
      { id: idsA[0], score: 0.99 },
      { id: idsB[0], score: 0.98 },
    ];
    const inA = await runSearch(fakeEnvWithStubs(leaky), "ws-a", "uniquealpha uniquebeta", 10, 0, {
      strategy: "semantic",
      rerank: false,
      userId: null,
    });
    expect(inA.mode).toBe("semantic");
    expect(inA.degraded).toBe(false);
    expect(inA.results).toHaveLength(1);
    expect(inA.results[0].title).toBe("Alpha notes");
    expect(inA.results[0].semantic_rank).toBe(1);
    expect(inA.results[0].bm25).toBeNull();

    const inB = await runSearch(fakeEnvWithStubs(leaky), "ws-b", "uniquealpha uniquebeta", 10, 0, {
      strategy: "semantic",
      rerank: false,
      userId: null,
    });
    expect(inB.results).toHaveLength(1);
    expect(inB.results[0].title).toBe("Beta notes");
  });

  it("hybrid search degrades to keyword-only when neurons are exhausted, and never calls the AI", async () => {
    await insertWorkspace(db, "ws-degraded", "Workspace Degraded");
    const doc = {
      title: "Degraded notes",
      source: "d.md",
      chunks: [{ text: "degradedterm lives here for the fallback test", ord: 0 }],
    };
    await insertDocumentWithChunks(db, "ws-degraded", "ws-degraded-col", doc, await contentHashForDocument(doc), null);
    await recordUsage(fakeEnv(), "ws-degraded", "neurons", 10_000);
    const throwingAi = {
      run: async () => {
        throw new Error("AI must not be called when neurons are exhausted");
      },
    };
    const env = {
      DB: db,
      AI: throwingAi,
      VECTORS: stubVectors([]),
    } as unknown as Env;
    const outcome = await runSearch(env, "ws-degraded", "degradedterm", 10, 0, {
      strategy: "hybrid",
      rerank: true,
      userId: null,
    });
    expect(outcome.degraded).toBe(true);
    expect(outcome.mode).toBe("keyword");
    expect(outcome.reason).toContain("Semantic search paused until");
    expect(outcome.reason).toContain("keyword results only");
    expect(outcome.total).toBe(1);
    expect(outcome.results[0].title).toBe("Degraded notes");
    // The account-wide counter saw those neurons too, so clear the
    // in-memory counters before the hybrid tests below.
    resetMemoryBudgetsForTests();
  });

  // D1 allows at most 100 bound variables per statement (measured in
  // Miniflare: 100 succeed, 101 fail with "too many SQL variables").
  // The embedded-marking UPDATE and the chunk-detail fetch both build
  // IN (...) lists, so they must batch. These tests prove they work past
  // 100 chunks, which the phase 5 benchmark needs (thousands of chunks).
  async function seedManyWorkspace(
    database: D1Database,
    workspaceId: string,
  ): Promise<string[]> {
    await insertWorkspace(database, workspaceId, `Workspace ${workspaceId}`);
    const chunks = Array.from({ length: 150 }, (_, i) => ({
      text: `manyterm chunk number ${i} with some filler words to embed`,
      ord: i,
    }));
    const doc = { title: "Many notes", source: "many.md", chunks };
    const inserted = await insertDocumentWithChunks(
      database,
      workspaceId,
      `${workspaceId}-col`,
      doc,
      await contentHashForDocument(doc),
      null,
    );
    return inserted.chunks.map((c) => c.id);
  }

  it("embedAndUpsertChunks marks more than 100 chunks embedded", async () => {
    const ids = await seedManyWorkspace(db, "ws-many");
    expect(ids).toHaveLength(150);
    const rows = await db
      .prepare("SELECT id, document_id, collection_id, text FROM chunks WHERE workspace_id = ? ORDER BY rowid ASC")
      .bind("ws-many")
      .all<ChunkToEmbed>();
    const chunks = rows.results ?? [];
    const env = {
      DB: db,
      AI: stubAi(),
      VECTORS: stubVectors([]),
    } as unknown as Env;
    const done = await embedAndUpsertChunks(env, "ws-many", chunks);
    expect(done.embedded).toBe(150);
    const row = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM chunks WHERE workspace_id = ? AND embedded = 1",
      )
      .bind("ws-many")
      .first<{ n: number }>();
    expect(row?.n).toBe(150);
  }, 60_000);

  it("hybrid search works when the fused list exceeds the D1 variable limit", async () => {
    // 150 chunks all containing "manyterm": keyword returns its top 50
    // and the stub Vectorize returns all 150, so the fused list is 150
    // unique chunks and the detail fetch binds 152 variables. Before
    // batching, D1 rejected anything over 100.
    const ids = await seedManyWorkspace(db, "ws-many-hybrid");
    expect(ids.length).toBe(150);
    const matches = ids.map((id, i) => ({ id, score: 0.99 - i * 0.001 }));
    const outcome = await runSearch(fakeEnvWithStubs(matches), "ws-many-hybrid", "manyterm", 10, 0, {
      strategy: "hybrid",
      rerank: false,
      userId: null,
    });
    expect(outcome.mode).toBe("hybrid");
    expect(outcome.degraded).toBe(false);
    expect(outcome.total).toBe(150);
    expect(outcome.results).toHaveLength(10);
  }, 60_000);

  it("semantic search works over HTTP on the sample workspace with real ranks", async () => {
    const ids = await chunkIdsFor(db, "sample");
    const matches = ids.map((id, i) => ({ id, score: 0.9 - i * 0.01 }));
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=bm25&strategy=semantic&rerank=false",
      {},
      fakeEnvWithStubs(matches),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mode: string;
      degraded: boolean;
      total: number;
      results: { semantic_rank: number | null; keyword_rank: number | null; rrf_score: number | null; bm25: number | null }[];
      explain: { neurons_used: number; reranked: boolean };
    };
    expect(body.mode).toBe("semantic");
    expect(body.degraded).toBe(false);
    expect(body.total).toBeGreaterThan(0);
    expect(body.results[0].semantic_rank).toBe(1);
    expect(body.results[0].keyword_rank).toBeNull();
    expect(body.results[0].bm25).toBeNull();
    expect(body.explain.neurons_used).toBeGreaterThan(0);
    expect(body.explain.reranked).toBe(false);
  });

  it("hybrid search over HTTP fuses and reranks, with RRF and rerank scores", async () => {
    const ids = await chunkIdsFor(db, "sample");
    const matches = ids.map((id, i) => ({ id, score: 0.9 - i * 0.01 }));
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=bm25&strategy=hybrid",
      {},
      fakeEnvWithStubs(matches),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mode: string;
      degraded: boolean;
      total: number;
      results: { semantic_rank: number | null; keyword_rank: number | null; rrf_score: number | null; rerank_score: number | null }[];
      explain: { neurons_used: number; reranked: boolean; keyword_weight: number; semantic_weight: number };
    };
    expect(body.mode).toBe("hybrid");
    expect(body.degraded).toBe(false);
    expect(body.total).toBeGreaterThan(0);
    expect(body.results[0].rrf_score).not.toBeNull();
    expect((body.results[0].rrf_score as number)).toBeGreaterThan(0);
    expect(body.explain.reranked).toBe(true);
    expect(body.results[0].rerank_score).not.toBeNull();
    expect(body.explain.keyword_weight).toBe(0.5);
    expect(body.explain.semantic_weight).toBe(0.5);
  });

  it("hybrid search without AI or Vectorize bindings degrades instead of failing", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=bm25&strategy=hybrid",
      {},
      fakeEnv(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mode: string;
      degraded: boolean;
      reason: string;
      total: number;
    };
    expect(body.mode).toBe("keyword");
    expect(body.degraded).toBe(true);
    expect(body.reason).toContain("Semantic search is unavailable");
    expect(body.total).toBeGreaterThan(0);
  });

  it("adaptive routing resolves a question to hybrid and a short query to keyword", async () => {
    const ids = await chunkIdsFor(db, "sample");
    const matches = ids.map((id, i) => ({ id, score: 0.9 - i * 0.01 }));
    const question = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=What%20is%20BM25%3F&strategy=adaptive&rerank=false",
      {},
      fakeEnvWithStubs(matches),
    );
    expect(question.status).toBe(200);
    const qBody = (await question.json()) as {
      mode: string;
      explain: { strategy: string; keyword_weight: number; semantic_weight: number };
    };
    expect(qBody.mode).toBe("hybrid");
    expect(qBody.explain.strategy).toBe("adaptive");
    expect(qBody.explain.keyword_weight).toBe(0.2);
    expect(qBody.explain.semantic_weight).toBe(0.8);

    const short = await app.request(
      "https://search.avenash-kumar.com/api/workspaces/sample/search?q=bm25&strategy=adaptive",
      {},
      fakeEnvWithStubs(matches),
    );
    const sBody = (await short.json()) as { mode: string };
    expect(sBody.mode).toBe("keyword");
  });

  it("ACL: a private document is searchable by its owner and invisible to another member, not even as a count", async () => {
    const asOwner = await keywordSearch(fakeEnv(), "ws-a", "privatealpha", 10, 0, {
      strategy: "keyword",
      userId: "u-a",
    });
    expect(asOwner.total).toBe(1);
    expect(asOwner.results[0].title).toBe("Private alpha notes");

    const asMember = await keywordSearch(fakeEnv(), "ws-a", "privatealpha", 10, 0, {
      strategy: "keyword",
      userId: "u-b",
    });
    expect(asMember.total).toBe(0);
    expect(asMember.results).toEqual([]);
  });

  it("ACL: cross-workspace document fetch returns 404", async () => {
    const alphaId = await documentIdFor("ws-a", "Alpha notes");
    const res = await authedRequest(`/api/workspaces/ws-a/documents/${alphaId}`, "u-c");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
  });

  it("ACL: an ACL-denied document fetch returns 404, hides the text, and logs a denied read", async () => {
    const privateId = await documentIdFor("ws-a", "Private alpha notes");
    const denied = await authedRequest(`/api/workspaces/ws-a/documents/${privateId}`, "u-b");
    expect(denied.status).toBe(404);
    const deniedBody = (await denied.json()) as { error: { code: string } };
    expect(deniedBody.error.code).toBe("not_found");

    const auditRow = await db
      .prepare(
        "SELECT id FROM audit_log WHERE workspace_id = ? AND action = 'read.denied' AND target_id = ?",
      )
      .bind("ws-a", privateId)
      .first<{ id: string }>();
    expect(auditRow).not.toBeNull();

    const allowed = await authedRequest(`/api/workspaces/ws-a/documents/${privateId}`, "u-a");
    expect(allowed.status).toBe(200);
    const allowedBody = (await allowed.json()) as {
      document: { title: string };
      chunks: { text: string }[];
    };
    expect(allowedBody.document.title).toBe("Private alpha notes");
    expect(allowedBody.chunks[0].text).toContain("privatealpha");
  });

  it("ACL: the document list shows only documents the caller may read", async () => {
    const asMember = await authedRequest("/api/workspaces/ws-a/documents", "u-b");
    expect(asMember.status).toBe(200);
    const memberBody = (await asMember.json()) as { documents: { title: string }[] };
    expect(memberBody.documents.map((d) => d.title)).toContain("Alpha notes");
    expect(memberBody.documents.map((d) => d.title)).not.toContain("Private alpha notes");

    const asOwner = await authedRequest("/api/workspaces/ws-a/documents", "u-a");
    const ownerBody = (await asOwner.json()) as { documents: { title: string }[] };
    expect(ownerBody.documents.map((d) => d.title)).toContain("Private alpha notes");
  });

  it("ACL: the workspace owner can share a document with the whole workspace and revoke it", async () => {
    const ownedId = await documentIdFor("ws-owned", "Owned notes");
    const before = await authedRequest(`/api/workspaces/ws-owned/documents/${ownedId}`, "u-b");
    expect(before.status).toBe(404);

    const aclBefore = await authedRequest(`/api/workspaces/ws-owned/documents/${ownedId}/acl`, "u-a");
    expect(aclBefore.status).toBe(200);
    const aclBody = (await aclBefore.json()) as { principals: string[] };
    expect(aclBody.principals).toContain("user:u-a");

    const nonOwnerPut = await authedRequest(
      `/api/workspaces/ws-owned/documents/${ownedId}/acl`,
      "u-b",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principals: ["workspace"] }),
      },
    );
    expect(nonOwnerPut.status).toBe(404);

    const shared = await authedRequest(
      `/api/workspaces/ws-owned/documents/${ownedId}/acl`,
      "u-a",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principals: ["workspace"] }),
      },
    );
    expect(shared.status).toBe(200);
    const sharedBody = (await shared.json()) as { principals: string[] };
    expect(sharedBody.principals).toContain("workspace");
    expect(sharedBody.principals).toContain("user:u-a");

    const asMember = await authedRequest(`/api/workspaces/ws-owned/documents/${ownedId}`, "u-b");
    expect(asMember.status).toBe(200);

    const revoked = await authedRequest(
      `/api/workspaces/ws-owned/documents/${ownedId}/acl`,
      "u-a",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principals: [] }),
      },
    );
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as { principals: string[] };
    expect(revokedBody.principals).toEqual(["user:u-a"]);
    const afterRevoke = await authedRequest(`/api/workspaces/ws-owned/documents/${ownedId}`, "u-b");
    expect(afterRevoke.status).toBe(404);
  });

  it("audit: the workspace owner can read the audit log and a member cannot", async () => {
    const asOwner = await authedRequest("/api/workspaces/ws-owned/audit", "u-a");
    expect(asOwner.status).toBe(200);
    const body = (await asOwner.json()) as {
      audit: { action: string; target_id: string | null }[];
    };
    const actions = body.audit.map((e) => e.action);
    expect(actions).toContain("acl.change");
    expect(actions).toContain("read.denied");

    const asMember = await authedRequest("/api/workspaces/ws-owned/audit", "u-b");
    expect(asMember.status).toBe(404);
  });

  it("direct D1: the WHERE clause itself enforces isolation with the application layer bypassed", async () => {
    // No route, no access helper, no application filter: the SQL text the
    // app uses, executed directly against D1 with attacker-chosen
    // parameters. A wrong workspace or a wrong principal must return
    // nothing, and the correct pair must return the row.
    const privateId = await documentIdFor("ws-a", "Private alpha notes");
    const fts = '"privatealpha"';

    const wrongWorkspace = await db
      .prepare(SEARCH_RESULTS_SQL)
      .bind(fts, "ws-b", "user:u-a", 10, 0)
      .all();
    expect(wrongWorkspace.results ?? []).toHaveLength(0);

    const wrongPrincipal = await db
      .prepare(SEARCH_RESULTS_SQL)
      .bind(fts, "ws-a", "user:u-b", 10, 0)
      .all();
    expect(wrongPrincipal.results ?? []).toHaveLength(0);

    const wrongWorkspaceCount = await db
      .prepare(SEARCH_COUNT_SQL)
      .bind(fts, "ws-b", "user:u-a")
      .first<{ total: number }>();
    expect(wrongWorkspaceCount?.total).toBe(0);
    const wrongPrincipalCount = await db
      .prepare(SEARCH_COUNT_SQL)
      .bind(fts, "ws-a", "user:u-b")
      .first<{ total: number }>();
    expect(wrongPrincipalCount?.total).toBe(0);

    const rightPair = await db
      .prepare(SEARCH_RESULTS_SQL)
      .bind(fts, "ws-a", "user:u-a", 10, 0)
      .all<{ chunk_id: string }>();
    expect(rightPair.results ?? []).toHaveLength(1);

    // The document-fetch query shape, direct: wrong principal, no row.
    const docSql = `SELECT d.id FROM documents d WHERE d.id = ? AND d.workspace_id = ? AND ${aclExistsSql("d")}`;
    const deniedDoc = await db
      .prepare(docSql)
      .bind(privateId, "ws-a", "user:u-b")
      .first<{ id: string }>();
    expect(deniedDoc).toBeNull();
    const allowedDoc = await db
      .prepare(docSql)
      .bind(privateId, "ws-a", "user:u-a")
      .first<{ id: string }>();
    expect(allowedDoc?.id).toBe(privateId);

    // The chunk re-read query shape, direct: a chunk id from ws-a asked
    // for under ws-b returns nothing.
    const chunkRows = await db
      .prepare("SELECT id FROM chunks WHERE document_id = ?")
      .bind(privateId)
      .all<{ id: string }>();
    const chunkId = (chunkRows.results ?? [])[0].id;
    const foreign = await db
      .prepare(`${CHUNK_DETAILS_SQL}(?)`)
      .bind("ws-b", "user:u-a", chunkId)
      .all();
    expect(foreign.results ?? []).toHaveLength(0);
    const own = await db
      .prepare(`${CHUNK_DETAILS_SQL}(?)`)
      .bind("ws-a", "user:u-a", chunkId)
      .all();
    expect(own.results ?? []).toHaveLength(1);
  });
});
