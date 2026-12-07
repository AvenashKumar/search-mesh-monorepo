// Vector checkpoint round-trip: save vectors keyed by "<doc id>:<ord>",
// re-ingest the same documents (new random chunk ids), load the
// checkpoint, and prove the vectors land on the correct new chunk ids.
// Uses fake 384-d vectors, so no model download is needed.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { contentHashForDocument, insertDocumentWithChunks } from "../src/lib/ingest";
import { upsertChunkVectors, queryVectors } from "../src/lib/embeddings";
import { createLocalVectorIndex } from "./local-vectors";
import {
  CHECKPOINT_CHUNK_CHARS,
  chunkKey,
  loadCheckpoint,
  saveCheckpoint,
} from "./checkpoint";
import type { Env } from "../src/env";
import type { ChunkToEmbed } from "../src/lib/embeddings";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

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
      if (statement.length === 0) continue;
      await database.prepare(statement).run();
    }
  }
}

const DOCS = [
  {
    beirId: "doc-a",
    title: "Alpha",
    text: "alpha one alpha two alpha three",
  },
  {
    beirId: "doc-b",
    title: "Beta",
    // Long enough to split into two chunks at a small chunk size, so the
    // ord mapping is exercised, not just single-chunk docs.
    text: "beta ".repeat(400),
  },
];

// Fake 384-d vectors, distinct per chunk, so a wrong mapping is visible.
function fakeVector(seed: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < 384; i++) {
    out.push(Math.sin(seed * 1000 + i) * 0.5 + 0.5);
  }
  const norm = Math.sqrt(out.reduce((n, v) => n + v * v, 0));
  return out.map((v) => v / norm);
}

let dataDir: string;

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "sm-checkpoint-"));
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function freshDb(name: string): Promise<{ mf: Miniflare; db: D1Database }> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: { DB: name },
    }),
  );
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  await db
    .prepare(
      "INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind("ws", "ws", "system", Date.now())
    .run();
  await db
    .prepare(
      "INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind("ws-col", "ws", "col", Date.now())
    .run();
  return { mf, db };
}

async function ingestAll(
  db: D1Database,
): Promise<{ chunks: ChunkToEmbed[]; keys: string[] }> {
  const chunks: ChunkToEmbed[] = [];
  const keys: string[] = [];
  for (const doc of DOCS) {
    const texts = [doc.text];
    // Split the long doc into two chunks to exercise ord > 0.
    if (doc.beirId === "doc-b") {
      const half = Math.floor(doc.text.length / 2);
      texts[0] = doc.text.slice(0, half);
      texts.push(doc.text.slice(half));
    }
    const input = {
      title: doc.title,
      source: `beir:test:${doc.beirId}`,
      chunks: texts.map((text, ord) => ({ text, ord })),
    };
    const inserted = await insertDocumentWithChunks(
      db,
      "ws",
      "ws-col",
      input,
      await contentHashForDocument(input),
      null,
    );
    chunks.push(...inserted.chunks);
    inserted.chunks.forEach((_chunk, j) => {
      keys.push(chunkKey(doc.beirId, j));
    });
  }
  return { chunks, keys };
}

describe("vector checkpoint", () => {
  it("round-trips vectors onto re-ingested chunks with the same keys", async () => {
    const { mf, db } = await freshDb("sm-checkpoint-a");
    try {
      const { chunks, keys } = await ingestAll(db);
      expect(chunks.length).toBe(3);
      expect(keys).toEqual(["doc-a:0", "doc-b:0", "doc-b:1"]);

      const vectors = createLocalVectorIndex();
      const env = { DB: db, VECTORS: vectors } as unknown as Env;
      const fake = chunks.map((_, i) => fakeVector(i + 1));
      await upsertChunkVectors(env, "ws", chunks, fake);
      const chunkIdToKey = new Map(chunks.map((c, i) => [c.id, keys[i]]));
      await saveCheckpoint(dataDir, "scifact", vectors, chunkIdToKey);

      // Fresh database and index, same documents: new random chunk ids.
      const second = await freshDb("sm-checkpoint-b");
      try {
        const reingested = await ingestAll(second.db);
        expect(reingested.chunks.map((c) => c.id)).not.toEqual(
          chunks.map((c) => c.id),
        );
        const loaded = await loadCheckpoint(dataDir, "scifact", 3);
        expect(loaded).not.toBeNull();
        const index2 = createLocalVectorIndex();
        const env2 = { DB: second.db, VECTORS: index2 } as unknown as Env;
        const ordered = reingested.chunks.map((_, i) => {
          const found = loaded?.get(reingested.keys[i]);
          expect(found).toBeDefined();
          return found as number[];
        });
        await upsertChunkVectors(env2, "ws", reingested.chunks, ordered);

        // Query with doc-b chunk 1's vector: the top match must be the
        // NEW chunk id for doc-b:1, proving the key mapping is right.
        const target = reingested.chunks[2];
        const matches = await queryVectors(env2, ordered[2], "ws", 3);
        expect(matches[0].chunk_id).toBe(target.id);
        expect(matches[0].score).toBeCloseTo(1, 5);
      } finally {
        await second.mf.dispose();
      }
    } finally {
      await mf.dispose();
    }
  }, 120_000);

  it("rejects a checkpoint for another dataset or a wrong chunk count", async () => {
    const { mf, db } = await freshDb("sm-checkpoint-c");
    try {
      const { chunks, keys } = await ingestAll(db);
      const vectors = createLocalVectorIndex();
      const env = { DB: db, VECTORS: vectors } as unknown as Env;
      await upsertChunkVectors(
        env,
        "ws",
        chunks,
        chunks.map((_, i) => fakeVector(i + 1)),
      );
      await saveCheckpoint(
        dataDir,
        "scifact",
        vectors,
        new Map(chunks.map((c, i) => [c.id, keys[i]])),
      );
      expect(await loadCheckpoint(dataDir, "nfcorpus", 3)).toBeNull();
      expect(await loadCheckpoint(dataDir, "scifact", 99)).toBeNull();
      expect(await loadCheckpoint(dataDir, "scifact", 3)).not.toBeNull();
    } finally {
      await mf.dispose();
    }
  }, 120_000);

  it("chunk size constant matches the runner's chunking", () => {
    expect(CHECKPOINT_CHUNK_CHARS).toBe(2000);
  });
});
