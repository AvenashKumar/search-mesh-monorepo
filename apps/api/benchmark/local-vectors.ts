// In-memory exact nearest-neighbour stand-in for the Vectorize binding,
// for the SearchMesh phase 5 benchmark suite.
//
// The benchmark runs the engine locally (Miniflare D1) instead of against
// live Vectorize, because Vectorize bills queried dimensions as
// (queried + stored) x dims against a 30M/month free allowance, so a large
// live benchmark would blow the monthly budget. The runner drops the object
// from createLocalVectorIndex() into the engine's Env as env.VECTORS, then
// calls the app's real runSearch(). The shapes match what the engine
// expects (see src/lib/embeddings.ts): upsert returns an object with a
// numeric count, query returns { matches: [{ id, score }] }.
//
// Brute-force exact cosine similarity, no dependencies. Correctness over
// speed: the benchmark corpus is small enough that an exact scan is fine.

export interface LocalVectorItem {
  id: string;
  values: number[];
  metadata: Record<string, string>;
}

export interface LocalVectorQueryOptions {
  topK: number;
  filter?: { workspace_id?: { $eq: string } };
  /** Accepted for shape compatibility with the Vectorize binding; ignored. */
  returnMetadata?: string;
}

export interface LocalVectorIndex {
  upsert(items: LocalVectorItem[]): { count: number };
  query(
    embedding: number[],
    opts: LocalVectorQueryOptions,
  ): { matches: { id: string; score: number }[] };
  /** All stored items, for checkpointing the index to disk. */
  entries(): LocalVectorItem[];
}

/** Cosine similarity between two vectors. Returns 0 when either is zero. */
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export function createLocalVectorIndex(): LocalVectorIndex {
  const store = new Map<string, LocalVectorItem>();
  return {
    upsert(items: LocalVectorItem[]): { count: number } {
      for (const item of items) {
        // Replaces any existing vector with the same id.
        store.set(item.id, item);
      }
      return { count: items.length };
    },

    query(
      embedding: number[],
      opts: LocalVectorQueryOptions,
    ): { matches: { id: string; score: number }[] } {
      const workspaceFilter = opts.filter?.workspace_id?.$eq;
      const scored: { id: string; score: number }[] = [];
      for (const item of store.values()) {
        // Apply the workspace_id metadata filter when given, exactly like
        // the engine's queryVectors filter on live Vectorize.
        if (
          workspaceFilter !== undefined &&
          item.metadata.workspace_id !== workspaceFilter
        ) {
          continue;
        }
        scored.push({
          id: item.id,
          score: cosineSimilarity(embedding, item.values),
        });
      }
      scored.sort((a, b) => b.score - a.score);
      return { matches: scored.slice(0, opts.topK) };
    },

    entries(): LocalVectorItem[] {
      return [...store.values()];
    },
  };
}
