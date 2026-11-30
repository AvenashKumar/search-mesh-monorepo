// Workspace isolation proof against a real local D1 (Miniflare).
// Seeds two workspaces with overlapping terms and proves a search in one
// never returns the other's chunks, then exercises the public sample
// search route over HTTP.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "./index";
import type { Env } from "./env";
import { keywordSearch } from "./lib/search";
import {
  contentHashForDocument,
  insertDocumentWithChunks,
} from "./lib/ingest";
import { ensureSampleWorkspace } from "./lib/seed";

const MIGRATION_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
  "0001_init.sql",
);

let mf: Miniflare;
let db: D1Database;

async function applyMigration(database: D1Database): Promise<void> {
  const sql = readFileSync(MIGRATION_PATH, "utf8");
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
});
