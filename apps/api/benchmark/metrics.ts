// Benchmark metrics for SearchMesh Phase 5.
// Pure TypeScript, no dependencies. These functions evaluate one query's
// ranked results at document level.
//
// Document-level ranking: search returns chunks, so the runner maps each
// chunk back to its document and deduplicates, keeping the best (lowest)
// rank per document, BEFORE calling these functions. Callers must pass
// deduplicated document ids in rank order, best first.
// - recallAtK and mrrAtK are naturally duplicate-insensitive (they look
//   up set membership, or stop at the first hit), but ndcgAtK would
//   double-count a duplicated document, so dedupe first for all three.
// - k is the cutoff (10 for NDCG@10 and Recall@10). Only the first k
//   entries of rankedDocIds are considered.
// - All three ranking metrics return 0 when there are no relevant docs,
//   so a query with no judged relevant documents never divides by zero.

export interface MetricSummary {
  count: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
}

/**
 * NDCG at k with graded relevance.
 * DCG sums gain / discount over the top k, where gain is 2^rel - 1 and
 * discount is 1 / log2(rank + 1) with rank 1-based. IDCG is the same sum
 * over the ideal order (relevant docs sorted by relevance descending,
 * truncated to k). Returns 0 when there are no relevant docs (IDCG is 0),
 * or when k is 0 or less.
 */
export function ndcgAtK(
  rankedDocIds: string[],
  relevant: Map<string, number>,
  k: number,
): number {
  if (k <= 0) return 0;
  const gains = [...relevant.values()].filter((rel) => rel > 0);
  if (gains.length === 0) return 0;

  const topK = rankedDocIds.slice(0, k);
  let dcg = 0;
  for (let i = 0; i < topK.length; i++) {
    const rel = relevant.get(topK[i]) ?? 0;
    if (rel > 0) {
      dcg += (2 ** rel - 1) / Math.log2(i + 2);
    }
  }

  const ideal = gains.sort((a, b) => b - a).slice(0, k);
  let idcg = 0;
  for (let i = 0; i < ideal.length; i++) {
    idcg += (2 ** ideal[i] - 1) / Math.log2(i + 2);
  }
  if (idcg === 0) return 0;
  return dcg / idcg;
}

/**
 * Recall at k: fraction of relevant docs present in the top k.
 * Expects deduplicated document ids (see the module note above).
 * Returns 0 when there are no relevant docs, or when k is 0 or less.
 */
export function recallAtK(
  rankedDocIds: string[],
  relevant: Set<string>,
  k: number,
): number {
  if (k <= 0 || relevant.size === 0) return 0;
  const topK = new Set(rankedDocIds.slice(0, k));
  let found = 0;
  for (const docId of relevant) {
    if (topK.has(docId)) found++;
  }
  return found / relevant.size;
}

/**
 * MRR at k: reciprocal rank (1 / rank, rank 1-based) of the first
 * relevant doc within the top k, else 0. Expects deduplicated document
 * ids (see the module note above). Returns 0 when there are no relevant
 * docs, or when k is 0 or less.
 */
export function mrrAtK(
  rankedDocIds: string[],
  relevant: Set<string>,
  k: number,
): number {
  if (k <= 0 || relevant.size === 0) return 0;
  const topK = rankedDocIds.slice(0, k);
  for (let i = 0; i < topK.length; i++) {
    if (relevant.has(topK[i])) return 1 / (i + 1);
  }
  return 0;
}

/** Arithmetic mean, 0 for empty input. */
export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/**
 * The p-th percentile (p in 0..100) using nearest-rank: sort ascending,
 * take the value at rank ceil(p / 100 * n), clamped to 1..n. So p50 of
 * 1..100 is 50 and p95 of 1..100 is 95. Returns 0 for empty input.
 * p is clamped to 0..100, so p = 0 returns the minimum.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, p));
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((clamped / 100) * sorted.length));
  return sorted[rank - 1];
}

/**
 * Small summary helper for a list of per-query metric values or
 * latencies. Empty input gives count 0 and 0 for every other field.
 */
export function summarize(values: number[]): MetricSummary {
  if (values.length === 0) {
    return { count: 0, mean: 0, p50: 0, p95: 0, max: 0 };
  }
  return {
    count: values.length,
    mean: mean(values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
  };
}
