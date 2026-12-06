// Embeddings and Vectorize, phase 2.
// Workers AI bge-small-en-v1.5 embeds every chunk (384-d, cosine index
// searchmesh-vectors); bge-reranker-base reranks the fused top 20.
// Every vector carries workspace_id, chunk_id, document_id, and
// collection_id as metadata, and every semantic query filters on
// workspace_id, so a search can never return another workspace's chunks.
// The chunk text itself is always re-read from D1 with a workspace filter,
// so a wrong or stale vector id can never leak another workspace's text.
//
// Vectorize insert path: the Worker uses the Vectorize binding
// (env.VECTORS.upsert), the documented Workers way to write vectors from a
// Worker. The phase 0 spike (docs/spikes.md, spike 4) proved the Vectorize
// REST insert endpoint silently accepts a JSON {"vectors": [...]} body and
// inserts 0 vectors; the working REST form is NDJSON multipart. The Worker
// never calls the REST endpoint at all: it holds no Cloudflare API token,
// and must not, so the JSON-body pitfall cannot happen here. Any future
// offline or scripted insert that does use the REST endpoint MUST use the
// NDJSON multipart form.
//
// A metadata index on workspace_id (string) is required before any vector
// is filterable: without it, a query filter on that property is rejected.
// It was created on the searchmesh-vectors index 2026-11-30, before the
// first vector was written. Only vectors inserted after the metadata index
// exists are filterable, which is why phase 2 writes no vectors before
// that index exists.

import type { Env } from "../env";
import { checkBudget, recordUsage } from "./budget";

export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const RERANKER_MODEL = "@cf/baai/bge-reranker-base";
export const EMBEDDING_DIMENSIONS = 384;
export const RERANK_TOP_N = 20;
export const BACKFILL_MAX_CHUNKS = 50;
export const EMBED_BATCH_SIZE = 50;
export const UPSERT_BATCH_SIZE = 100;
// D1 allows at most 100 bound variables per statement (measured in
// Miniflare: 100 bind params succeed, 101 fail with "too many SQL
// variables"). Any IN (...) list plus its other params must stay under
// that, so the embedded-marking UPDATE below runs in groups of 50.
export const MARK_EMBEDDED_BATCH_SIZE = 50;

// Neuron cost accounting.
// Cloudflare Workers AI bills in neurons at per-model, per-token rates
// (Workers AI pricing page, updated 2026-11-18, checked 2026-11-30):
//   bge-small-en-v1.5: 1,841 neurons per 1M input tokens.
//   bge-reranker-base: 283 neurons per 1M input tokens.
// AI.run does not return token counts, so input tokens are estimated as
// ceil(characters / 4), a standard rough estimate, and the result is
// rounded up to at least 1 neuron per AI call so the internal meter never
// reports 0 for work that ran. This is SearchMesh's accounting estimate,
// not the provider bill; the Cloudflare Workers AI dashboard is the
// source of truth for billed neurons. The estimate is deliberately
// conservative (rounded up, minimum 1 per call) so the internal meter
// trips before the real 10,000 per day allowance does.
export const NEURONS_PER_MILLION_TOKENS_EMBED = 1841;
export const NEURONS_PER_MILLION_TOKENS_RERANK = 283;

/** Rough token estimate from character count. Labelled an estimate. */
export function estimateTokensForChars(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

/** Estimated neurons to embed these texts with bge-small-en-v1.5. */
export function estimateEmbedNeurons(texts: string[]): number {
  const tokens = texts.reduce((n, t) => n + estimateTokensForChars(t.length), 0);
  return Math.max(1, Math.ceil((tokens * NEURONS_PER_MILLION_TOKENS_EMBED) / 1_000_000));
}

/** Estimated neurons to rerank these contexts against a query. */
export function estimateRerankNeurons(query: string, contexts: string[]): number {
  const tokens =
    estimateTokensForChars(query.length) +
    contexts.reduce((n, t) => n + estimateTokensForChars(t.length), 0);
  return Math.max(1, Math.ceil((tokens * NEURONS_PER_MILLION_TOKENS_RERANK) / 1_000_000));
}

export interface ChunkToEmbed {
  id: string;
  document_id: string;
  collection_id: string;
  text: string;
}

/** The metadata stored on every vector. workspace_id is filterable. */
export function vectorMetadata(
  workspaceId: string,
  chunk: ChunkToEmbed,
): Record<string, string> {
  return {
    workspace_id: workspaceId,
    chunk_id: chunk.id,
    document_id: chunk.document_id,
    collection_id: chunk.collection_id,
  };
}

/** Embed texts with bge-small-en-v1.5. Throws when the AI binding is missing. */
export async function embedTexts(env: Env, texts: string[]): Promise<number[][]> {
  if (!env.AI) throw new Error("Workers AI binding is not available");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const res = (await env.AI.run(EMBEDDING_MODEL, { text: batch })) as {
      data?: number[][];
    };
    const data = res?.data;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error("Embedding model returned an unexpected response shape");
    }
    for (const vec of data) {
      if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Embedding model returned ${vec?.length ?? 0} dimensions, expected ${EMBEDDING_DIMENSIONS}`,
        );
      }
      out.push(vec);
    }
  }
  return out;
}

/** Embed one query string. */
export async function embedQuery(env: Env, query: string): Promise<number[]> {
  const [vec] = await embedTexts(env, [query]);
  return vec;
}

export interface RerankHit {
  index: number;
  score: number;
}

/**
 * Rerank contexts against a query with bge-reranker-base. Returns hits
 * sorted best first. Throws when the AI binding is missing.
 */
export async function rerank(
  env: Env,
  query: string,
  contexts: string[],
): Promise<RerankHit[]> {
  if (!env.AI) throw new Error("Workers AI binding is not available");
  // NOTE: the pinned @cloudflare/workers-types (4.20241127.0) omits the
  // documented `query` field from Ai_Cf_Baai_Bge_Reranker_Base_Input (the
  // doc comment for it is there, the field is not), so this call is typed
  // loosely. `query` is real: the model docs show
  // env.AI.run('@cf/baai/bge-reranker-base', { query, contexts }).
  const run = env.AI.run as unknown as (
    model: string,
    inputs: Record<string, unknown>,
  ) => Promise<{ response?: { id?: number; score?: number }[] }>;
  const res = await run(RERANKER_MODEL, {
    query,
    contexts: contexts.map((text) => ({ text })),
    top_k: contexts.length,
  });
  const hits = (res?.response ?? [])
    .filter((h) => typeof h.id === "number" && typeof h.score === "number")
    .map((h) => ({ index: h.id as number, score: h.score as number }))
    .sort((a, b) => b.score - a.score);
  return hits;
}

/**
 * Upsert chunk vectors into Vectorize via the binding, in batches. The
 * vector id is the chunk id, so a match can always be joined back to D1.
 * Verifies the mutation count when the binding reports one.
 */
export async function upsertChunkVectors(
  env: Env,
  workspaceId: string,
  chunks: ChunkToEmbed[],
  vectors: number[][],
): Promise<void> {
  if (!env.VECTORS) throw new Error("Vectorize binding is not available");
  if (chunks.length !== vectors.length) {
    throw new Error("Chunk and vector counts do not match for upsert");
  }
  for (let i = 0; i < chunks.length; i += UPSERT_BATCH_SIZE) {
    const batchChunks = chunks.slice(i, i + UPSERT_BATCH_SIZE);
    const batchVectors = vectors.slice(i, i + UPSERT_BATCH_SIZE);
    const result = (await env.VECTORS.upsert(
      batchChunks.map((chunk, j) => ({
        id: chunk.id,
        values: batchVectors[j],
        metadata: vectorMetadata(workspaceId, chunk),
      })),
    )) as unknown as { count?: number; ids?: string[]; mutationId?: string };
    // The beta binding returns { ids, count }; the newer Vectorize class
    // returns { mutationId } only. When a count is reported, check it.
    if (typeof result?.count === "number" && result.count !== batchChunks.length) {
      throw new Error(
        `Vectorize upsert reported ${result.count} vectors for a batch of ${batchChunks.length}`,
      );
    }
  }
}

/**
 * Embed chunks and upsert their vectors, then mark them embedded in D1.
 * Returns the estimated neurons used. The caller decides the budget: this
 * function assumes the caller already checked the neurons budget.
 */
export async function embedAndUpsertChunks(
  env: Env,
  workspaceId: string,
  chunks: ChunkToEmbed[],
): Promise<{ embedded: number; neurons: number }> {
  if (chunks.length === 0) return { embedded: 0, neurons: 0 };
  const vectors = await embedTexts(
    env,
    chunks.map((c) => c.text),
  );
  await upsertChunkVectors(env, workspaceId, chunks, vectors);
  const neurons = estimateEmbedNeurons(chunks.map((c) => c.text));
  await recordUsage(env, workspaceId, "neurons", neurons);
  // Mark embedded only after the upsert succeeded, so a failed upsert is
  // retried by the next backfill instead of silently lost. Batched: D1
  // allows at most 100 bound variables per statement, so one UPDATE for
  // a large ingest would fail with "too many SQL variables".
  for (let i = 0; i < chunks.length; i += MARK_EMBEDDED_BATCH_SIZE) {
    const batch = chunks.slice(i, i + MARK_EMBEDDED_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.prepare(
      `UPDATE chunks SET embedded = 1 WHERE workspace_id = ? AND id IN (${placeholders})`,
    )
      .bind(workspaceId, ...batch.map((c) => c.id))
      .run();
  }
  return { embedded: chunks.length, neurons };
}

/**
 * Best-effort embedding for ingest and seed: embedding must never fail an
 * upload or a seed. When the AI or Vectorize binding is missing, when the
 * neurons budget is exhausted, or when any call fails, the chunks stay
 * embedded = 0 and the lazy backfill in search picks them up later.
 */
export async function embedChunksBestEffort(
  env: Env,
  workspaceId: string,
  chunks: ChunkToEmbed[],
): Promise<{ embedded: number; neurons: number }> {
  if (chunks.length === 0) return { embedded: 0, neurons: 0 };
  try {
    if (!env.AI || !env.VECTORS) return { embedded: 0, neurons: 0 };
    const neurons = estimateEmbedNeurons(chunks.map((c) => c.text));
    const { allowed } = await checkBudget(env, workspaceId, "neurons", neurons);
    if (!allowed) {
      console.log(
        `Skipping embedding for ${chunks.length} chunks in ${workspaceId}: neurons budget exhausted, backfill will retry later`,
      );
      return { embedded: 0, neurons: 0 };
    }
    return await embedAndUpsertChunks(env, workspaceId, chunks);
  } catch (err) {
    console.log(
      `Embedding failed for ${chunks.length} chunks in ${workspaceId}, will backfill later: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { embedded: 0, neurons: 0 };
  }
}

export interface BackfillResult {
  backfilled: number;
  neurons: number;
  skipped: boolean;
}

/**
 * Lazy backfill: embed up to BACKFILL_MAX_CHUNKS chunks in this workspace
 * that have no vector yet (embedded = 0), oldest first. This is how the
 * live sample corpus, seeded in phase 1 before embeddings existed, gets
 * vectors: the first semantic or hybrid search of the workspace embeds its
 * missing chunks, then the search runs against the now-complete index.
 * Best effort and capped per call, so it never blocks a search for long
 * and never blows the neurons budget in one request.
 */
export async function backfillMissingVectors(
  env: Env,
  workspaceId: string,
  maxChunks = BACKFILL_MAX_CHUNKS,
): Promise<BackfillResult> {
  try {
    if (!env.AI || !env.VECTORS) return { backfilled: 0, neurons: 0, skipped: true };
    const rows = await env.DB.prepare(
      `SELECT id, document_id, collection_id, text FROM chunks
       WHERE workspace_id = ? AND embedded = 0 ORDER BY created_at ASC LIMIT ?`,
    )
      .bind(workspaceId, maxChunks)
      .all<ChunkToEmbed>();
    const missing = rows.results ?? [];
    if (missing.length === 0) return { backfilled: 0, neurons: 0, skipped: false };
    const neurons = estimateEmbedNeurons(missing.map((c) => c.text));
    const { allowed } = await checkBudget(env, workspaceId, "neurons", neurons);
    if (!allowed) return { backfilled: 0, neurons: 0, skipped: true };
    const done = await embedAndUpsertChunks(env, workspaceId, missing);
    return { backfilled: done.embedded, neurons: done.neurons, skipped: false };
  } catch (err) {
    console.log(
      `Vector backfill skipped for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { backfilled: 0, neurons: 0, skipped: true };
  }
}

export interface VectorMatch {
  chunk_id: string;
  semantic_rank: number;
  score: number;
}

/**
 * Semantic nearest neighbours for a query embedding, filtered to this
 * workspace only. The filter needs the workspace_id metadata index on the
 * index; without it Vectorize rejects the query. Chunk text is NOT read
 * here: the caller joins match ids back to D1 with a workspace filter.
 */
export async function queryVectors(
  env: Env,
  embedding: number[],
  workspaceId: string,
  topK: number,
): Promise<VectorMatch[]> {
  if (!env.VECTORS) throw new Error("Vectorize binding is not available");
  const res = await env.VECTORS.query(embedding, {
    topK,
    filter: { workspace_id: { $eq: workspaceId } },
    returnMetadata: "none",
  });
  return (res.matches ?? []).map((m, i) => ({
    chunk_id: m.id,
    semantic_rank: i + 1,
    score: m.score,
  }));
}
