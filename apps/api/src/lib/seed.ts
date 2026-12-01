// Sample workspace seed: workspace id "sample", name "Sample corpus",
// owner "system", plus a small handful of documents so visitors can search
// without an account. Kept tiny (under 20 docs) in phase 1; the 1,000-doc
// SciFact slice is a later data task, not this one. Seeding is idempotent
// and runs lazily on first use of the sample workspace.

import type { Env } from "../env";
import { nowMs } from "./db";
import { contentHashForDocument, insertDocumentWithChunks, type IngestDocumentInput } from "./ingest";
import { embedChunksBestEffort, type ChunkToEmbed } from "./embeddings";
import { SAMPLE_WORKSPACE_ID } from "./access";

export const SAMPLE_COLLECTION_ID = "sample-collection";

export const SAMPLE_DOCS: IngestDocumentInput[] = [
  {
    title: "BM25 ranking",
    source: "sample/bm25.md",
    chunks: [
      {
        text: "BM25 is a ranking function that scores documents by how often the query terms appear, adjusted for document length. SearchMesh uses BM25 through SQLite FTS5 for its keyword search.",
        ord: 0,
      },
      {
        text: "The bm25() function in FTS5 returns a negative score where a lower value means a better match. Results are ordered by this score, most relevant first.",
        ord: 1,
      },
    ],
  },
  {
    title: "SQLite FTS5 full-text search",
    source: "sample/fts5.md",
    chunks: [
      {
        text: "FTS5 is the full-text search extension for SQLite. It builds a token index over text columns so MATCH queries find documents containing the query terms quickly.",
        ord: 0,
      },
      {
        text: "SearchMesh uses an FTS5 external-content table over the chunks table. The index holds tokens only, while the chunk text itself lives in the chunks table.",
        ord: 1,
      },
    ],
  },
  {
    title: "Cloudflare D1",
    source: "sample/d1.md",
    chunks: [
      {
        text: "D1 is Cloudflare's serverless SQLite database. SearchMesh stores workspaces, collections, documents, chunks, jobs, and the audit log in D1.",
        ord: 0,
      },
      {
        text: "The D1 free plan allows 5 million rows read and 100 thousand rows written per day. SearchMesh tracks its own usage and stops at 4.5 million reads and 90 thousand writes to leave headroom.",
        ord: 1,
      },
    ],
  },
  {
    title: "Cloudflare Workers",
    source: "sample/workers.md",
    chunks: [
      {
        text: "Cloudflare Workers run JavaScript at the edge, close to the visitor. SearchMesh is a single Worker built with Hono that serves both the API and the static web app.",
        ord: 0,
      },
    ],
  },
  {
    title: "Durable Objects",
    source: "sample/durable-objects.md",
    chunks: [
      {
        text: "Durable Objects provide strongly consistent storage and coordination. SearchMesh uses a BudgetCounter Durable Object with SQLite storage to track daily budget use per workspace.",
        ord: 0,
      },
      {
        text: "Each BudgetCounter instance holds the counters for one workspace and one UTC day, with get, increment, and check operations.",
        ord: 1,
      },
    ],
  },
  {
    title: "Reciprocal rank fusion",
    source: "sample/rrf.md",
    chunks: [
      {
        text: "Reciprocal rank fusion combines ranked lists from different search methods, such as keyword BM25 and vector search, into one list. Each result scores by the sum of one over a constant plus its rank in each list.",
        ord: 0,
      },
      {
        text: "RRF shipped in SearchMesh phase 2, together with embeddings and Vectorize semantic search. Keyword search alone was phase 1.",
        ord: 1,
      },
    ],
  },
  {
    title: "Cloudflare Queues",
    source: "sample/queues.md",
    chunks: [
      {
        text: "Cloudflare Queues pass messages between producers and consumers. SearchMesh sends large ingest uploads to an ingest queue so the upload request returns fast while indexing continues in the background.",
        ord: 0,
      },
    ],
  },
  {
    title: "Vectorize vector search",
    source: "sample/vectorize.md",
    chunks: [
      {
        text: "Vectorize is Cloudflare's vector database. SearchMesh stores one 384-dimensional embedding per chunk and queries the nearest neighbours for semantic search.",
        ord: 0,
      },
    ],
  },
];

export async function ensureSampleWorkspace(env: Env): Promise<void> {
  const db = env.DB;
  const existing = await db
    .prepare("SELECT id FROM workspaces WHERE id = ?")
    .bind(SAMPLE_WORKSPACE_ID)
    .first<{ id: string }>();
  if (existing) return;
  const now = nowMs();
  await db
    .prepare("INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(SAMPLE_WORKSPACE_ID, "Sample corpus", "system", now)
    .run();
  await db
    .prepare("INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)")
    .bind(SAMPLE_COLLECTION_ID, SAMPLE_WORKSPACE_ID, "Sample collection", now)
    .run();
  const seededChunks: ChunkToEmbed[] = [];
  for (const doc of SAMPLE_DOCS) {
    const hash = await contentHashForDocument(doc);
    const inserted = await insertDocumentWithChunks(
      db,
      SAMPLE_WORKSPACE_ID,
      SAMPLE_COLLECTION_ID,
      doc,
      hash,
      null,
    );
    seededChunks.push(...inserted.chunks);
  }
  // Phase 2: embed the sample chunks at seed time, so a fresh seed is
  // searchable semantically at once. Best effort: without AI or Vectorize
  // bindings (unit tests) the chunks stay embedded = 0 and the lazy
  // backfill in search covers them. Workspaces seeded in phase 1, before
  // embeddings existed, are covered by that same backfill.
  await embedChunksBestEffort(env, SAMPLE_WORKSPACE_ID, seededChunks);
}
