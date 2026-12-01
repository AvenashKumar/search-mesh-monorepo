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
import { keywordSearch, runSearch } from "./lib/search";
import { recordUsage } from "./lib/budget";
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
}, 120_000);

afterAll(async () => {
  await mf.dispose();
});

function fakeEnv(): Env {
  return { DB: db } as unknown as Env;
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
  });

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
});
