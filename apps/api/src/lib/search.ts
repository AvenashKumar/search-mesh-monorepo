// Search, phase 2: keyword (D1 FTS5 bm25), semantic (Vectorize), hybrid
// (RRF fusion), and adaptive (rule-based routing), with reranking.
// Every query filters on workspace_id, in the FTS queries, in the
// Vectorize filter, and again when chunk text is re-read from D1, so a
// search can never return another workspace's chunks. See
// src/search-isolation.test.ts for the proof.
// Snippets are plain text built from the chunk text: HTML tags are stripped
// and the client marks query terms, so no HTML is ever returned.

import type { Env } from "../env";
import { ApiError } from "./errors";
import { aclExistsSql, aclPrincipalFor } from "./acl";
import { logAudit } from "./audit";
import { checkBudget, getBudgetStatus, recordUsage } from "./budget";
import { SAMPLE_WORKSPACE_ID } from "./access";
import {
  RERANK_TOP_N,
  backfillMissingVectors,
  embedQuery,
  estimateEmbedNeurons,
  estimateRerankNeurons,
  queryVectors,
  rerank,
} from "./embeddings";

export const SEARCH_RESULTS_SQL = `SELECT c.id AS chunk_id, c.document_id, c.collection_id, c.text, d.title, bm25(chunks_fts) AS bm25
FROM chunks_fts
JOIN chunks c ON c.rowid = chunks_fts.rowid
JOIN documents d ON d.id = c.document_id
WHERE chunks_fts MATCH ? AND c.workspace_id = ? AND ${aclExistsSql("c")}
ORDER BY bm25(chunks_fts)
LIMIT ? OFFSET ?`;

export const SEARCH_COUNT_SQL = `SELECT COUNT(*) AS total
FROM chunks_fts
JOIN chunks c ON c.rowid = chunks_fts.rowid
WHERE chunks_fts MATCH ? AND c.workspace_id = ? AND ${aclExistsSql("c")}`;

// Chunk text re-read for fused and semantic results. The workspace filter
// here is the second isolation check: a Vectorize match whose id is stale
// or whose metadata is wrong can never return another workspace's text.
// The ACL check in the same query is the third: a vector match for a
// document the caller may not read is dropped here, before any text
// leaves the Worker.
export const CHUNK_DETAILS_SQL = `SELECT c.id AS chunk_id, c.document_id, c.collection_id, c.text, d.title
FROM chunks c
JOIN documents d ON d.id = c.document_id
WHERE c.workspace_id = ? AND ${aclExistsSql("c")} AND c.id IN `;

export interface SearchResultItem {
  chunk_id: string;
  document_id: string;
  collection_id: string;
  title: string;
  snippet: string;
  keyword_rank: number | null;
  semantic_rank: number | null;
  rrf_score: number | null;
  rerank_score: number | null;
  bm25: number | null;
}

export interface SearchExplain {
  query_type: string;
  strategy: string;
  keyword_weight: number;
  semantic_weight: number;
  neurons_used: number;
  reranked: boolean;
  latency: {
    keyword_ms: number;
    embed_ms: number;
    vector_ms: number;
    fuse_ms: number;
    acl_ms: number;
  };
}

export interface SearchOutcome {
  query: string;
  mode: string;
  degraded: boolean;
  reason?: string;
  results: SearchResultItem[];
  total: number;
  latency_ms: number;
  explain: SearchExplain;
  budget: { name: string; remaining: number; limit: number; reset_at: string };
}

interface SearchRow {
  chunk_id: string;
  document_id: string;
  collection_id: string;
  text: string;
  title: string;
  bm25: number;
}

interface ChunkDetail {
  chunk_id: string;
  document_id: string;
  collection_id: string;
  text: string;
  title: string;
}

export type Strategy = "keyword" | "semantic" | "hybrid" | "adaptive";

// RRF constant (k = 60), the standard value from the RRF paper.
export const RRF_K = 60;
// How many candidates each side contributes to the fusion. The fused list
// is at most twice this, and the page is sliced from it.
export const FUSION_TOP_K = 50;
// D1 allows at most 100 bound variables per statement (measured in
// Miniflare: 100 succeed, 101 fail with "too many SQL variables"). The
// chunk-detail fetch binds the workspace and principal plus one variable
// per chunk id, so it fetches in groups of 50 to stay safely under that.
const CHUNK_DETAILS_BATCH_SIZE = 50;

/**
 * Build an FTS5 MATCH query from free text. Terms are Unicode letters and
 * numbers, each double-quoted so FTS5 syntax characters in the input cannot
 * change the query, joined with OR for recall.
 */
export function buildFtsQuery(query: string): string | null {
  const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  // Capped: 500 characters of one-letter words would otherwise become
  // well over a hundred OR terms for D1 to evaluate on every search.
  const unique = [...new Set(terms.map((t) => t.toLowerCase()))].slice(0, 20);
  if (unique.length === 0) return null;
  return unique.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Plain-text snippet around the first query-term match, at most maxLen
 * characters. Never returns HTML: tags are stripped before truncating.
 */
export function buildSnippet(text: string, query: string, maxLen = 280): string {
  const plain = stripHtml(text);
  if (plain.length === 0) return "";
  const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).map((t) => t.toLowerCase());
  const lower = plain.toLowerCase();
  let firstAt = -1;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at !== -1 && (firstAt === -1 || at < firstAt)) firstAt = at;
  }
  if (firstAt === -1 || plain.length <= maxLen) {
    return plain.length > maxLen ? `${plain.slice(0, maxLen).trimEnd()}...` : plain;
  }
  const half = Math.floor(maxLen / 2);
  let start = Math.max(0, firstAt - half);
  let end = Math.min(plain.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);
  let snippet = plain.slice(start, end).trim();
  if (start > 0) snippet = `...${snippet}`;
  if (end < plain.length) snippet = `${snippet}...`;
  return snippet;
}

function detectQueryType(query: string): string {
  const trimmed = query.trim();
  if (trimmed.endsWith("?")) return "question";
  if (/^(who|what|when|where|why|how|is|are|can|does|do|should)\b/i.test(trimmed)) {
    return "question";
  }
  return "keywords";
}

export interface RouteDecision {
  strategy: "keyword" | "hybrid";
  query_type: string;
  keyword_weight: number;
  semantic_weight: number;
}

/**
 * Rule-based adaptive router. The rules are deliberately simple and are
 * documented in docs/api-contract.md:
 * 1. A question (ends with "?" or starts with a question word) leans
 *    semantic: hybrid with 20% keyword / 80% semantic. Questions are
 *    usually about meaning, not exact terms.
 * 2. A short query of 1 to 3 terms is a keyword query: BM25 only. Short
 *    queries are usually exact terms, names, or ids.
 * 3. A longer declarative query (4+ terms, not a question) is hybrid with
 *    even 50% / 50% weights: it has both exact terms and phrasing worth
 *    matching semantically.
 */
export function routeQuery(query: string): RouteDecision {
  const queryType = detectQueryType(query);
  const termCount = (query.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  if (queryType === "question") {
    return { strategy: "hybrid", query_type: queryType, keyword_weight: 0.2, semantic_weight: 0.8 };
  }
  if (termCount <= 3) {
    return { strategy: "keyword", query_type: queryType, keyword_weight: 1, semantic_weight: 0 };
  }
  return { strategy: "hybrid", query_type: queryType, keyword_weight: 0.5, semantic_weight: 0.5 };
}

export interface RankedRef {
  chunk_id: string;
  rank: number;
}

export interface FusedEntry {
  chunk_id: string;
  keyword_rank: number | null;
  semantic_rank: number | null;
  rrf_score: number;
}

/**
 * Reciprocal rank fusion, k = 60, with optional per-side weights
 * (weighted RRF). A result present in only one list scores from that list
 * alone; a result in both scores from both. Sorted best first.
 */
export function fuseRrf(
  keyword: RankedRef[],
  semantic: RankedRef[],
  opts: { k?: number; keywordWeight?: number; semanticWeight?: number } = {},
): FusedEntry[] {
  const k = opts.k ?? RRF_K;
  const keywordWeight = opts.keywordWeight ?? 0.5;
  const semanticWeight = opts.semanticWeight ?? 0.5;
  const scores = new Map<string, FusedEntry>();
  for (const ref of keyword) {
    const entry = scores.get(ref.chunk_id) ?? {
      chunk_id: ref.chunk_id,
      keyword_rank: null,
      semantic_rank: null,
      rrf_score: 0,
    };
    entry.keyword_rank = ref.rank;
    entry.rrf_score += keywordWeight * (1 / (k + ref.rank));
    scores.set(ref.chunk_id, entry);
  }
  for (const ref of semantic) {
    const entry = scores.get(ref.chunk_id) ?? {
      chunk_id: ref.chunk_id,
      keyword_rank: null,
      semantic_rank: null,
      rrf_score: 0,
    };
    entry.semantic_rank = ref.rank;
    entry.rrf_score += semanticWeight * (1 / (k + ref.rank));
    scores.set(ref.chunk_id, entry);
  }
  return [...scores.values()]
    .map((entry) => ({
      ...entry,
      rrf_score: Math.round(entry.rrf_score * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.rrf_score - a.rrf_score);
}

async function runKeywordQuery(
  env: Env,
  workspaceId: string,
  aclPrincipal: string,
  ftsQuery: string,
  limit: number,
  offset: number,
): Promise<{ rows: SearchRow[]; total: number; keywordMs: number }> {
  const started = Date.now();
  const countRow = await env.DB.prepare(SEARCH_COUNT_SQL)
    .bind(ftsQuery, workspaceId, aclPrincipal)
    .first<{ total: number }>();
  const total = countRow?.total ?? 0;
  const rowsResult = await env.DB.prepare(SEARCH_RESULTS_SQL)
    .bind(ftsQuery, workspaceId, aclPrincipal, limit, offset)
    .all<SearchRow>();
  return { rows: rowsResult.results ?? [], total, keywordMs: Date.now() - started };
}

async function fetchChunkDetails(
  env: Env,
  workspaceId: string,
  aclPrincipal: string,
  chunkIds: string[],
): Promise<{ details: Map<string, ChunkDetail>; aclMs: number }> {
  const started = Date.now();
  const details = new Map<string, ChunkDetail>();
  const unique = [...new Set(chunkIds)];
  if (unique.length === 0) return { details, aclMs: 0 };
  // Batched: one IN (...) for the whole fused list would exceed D1's
  // 100-variable limit (the fused list can be 100 ids plus the workspace
  // and principal), so fetch in groups and merge.
  for (let i = 0; i < unique.length; i += CHUNK_DETAILS_BATCH_SIZE) {
    const batch = unique.slice(i, i + CHUNK_DETAILS_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const result = await env.DB.prepare(`${CHUNK_DETAILS_SQL}(${placeholders})`)
      .bind(workspaceId, aclPrincipal, ...batch)
      .all<ChunkDetail>();
    for (const row of result.results ?? []) details.set(row.chunk_id, row);
  }
  return { details, aclMs: Date.now() - started };
}

function emptyOutcome(
  query: string,
  mode: string,
  strategy: string,
  queryType: string,
  keywordWeight: number,
  semanticWeight: number,
  budget: SearchOutcome["budget"],
  started: number,
): SearchOutcome {
  return {
    query,
    mode,
    degraded: false,
    results: [],
    total: 0,
    latency_ms: Date.now() - started,
    explain: {
      query_type: queryType,
      strategy,
      keyword_weight: keywordWeight,
      semantic_weight: semanticWeight,
      neurons_used: 0,
      reranked: false,
      latency: { keyword_ms: 0, embed_ms: 0, vector_ms: 0, fuse_ms: 0, acl_ms: 0 },
    },
    budget,
  };
}

export async function keywordSearch(
  env: Env,
  workspaceId: string,
  query: string,
  limit: number,
  offset: number,
  opts: { strategy: string; userId: string | null },
): Promise<SearchOutcome> {
  const started = Date.now();
  const ftsQuery = buildFtsQuery(query);
  const readBudget = await getBudgetStatus(env, workspaceId, "d1_reads");
  const budget = {
    name: "d1_reads",
    remaining: readBudget.remaining,
    limit: readBudget.limit,
    reset_at: readBudget.reset_at,
  };
  if (ftsQuery === null) {
    return emptyOutcome(query, "keyword", opts.strategy, detectQueryType(query), 1, 0, budget, started);
  }
  // One read-budget check before doing the work. The check amount is the
  // page size plus the count query; the actual rows read are recorded after.
  const { allowed, status } = await checkBudget(
    env,
    workspaceId,
    "d1_reads",
    limit + 1,
  );
  if (!allowed) {
    throw new ApiError(
      429,
      "budget_exceeded",
      `Daily d1_reads budget exhausted, try again after ${status.reset_at}`,
    );
  }
  const { rows, total, keywordMs } = await runKeywordQuery(env, workspaceId, aclPrincipalFor(opts.userId), ftsQuery, limit, offset);
  // Rows read is an estimate from what D1 actually returned: one count row
  // plus one row per result. D1 does not report rows scanned.
  await recordUsage(env, workspaceId, "d1_reads", rows.length + 1);
  if (workspaceId !== SAMPLE_WORKSPACE_ID && opts.userId) {
    await logAudit(env, workspaceId, opts.userId, "search", null, query.slice(0, 200));
  }
  const after = await getBudgetStatus(env, workspaceId, "d1_reads");
  return {
    query,
    mode: "keyword",
    degraded: false,
    results: rows.map((row, i) => ({
      chunk_id: row.chunk_id,
      document_id: row.document_id,
      collection_id: row.collection_id,
      title: row.title,
      snippet: buildSnippet(row.text, query),
      keyword_rank: offset + i + 1,
      semantic_rank: null,
      rrf_score: null,
      rerank_score: null,
      bm25: row.bm25,
    })),
    total,
    latency_ms: Date.now() - started,
    explain: {
      query_type: detectQueryType(query),
      strategy: opts.strategy,
      keyword_weight: 1,
      semantic_weight: 0,
      neurons_used: 0,
      reranked: false,
      latency: {
        keyword_ms: keywordMs,
        embed_ms: 0,
        vector_ms: 0,
        fuse_ms: 0,
        acl_ms: 0,
      },
    },
    budget: {
      name: "d1_reads",
      remaining: after.remaining,
      limit: after.limit,
      reset_at: after.reset_at,
    },
  };
}

/**
 * Keyword-only fallback for a semantic or hybrid search that cannot run
 * its vector side: neurons exhausted, or the AI or Vectorize binding is
 * missing. The search still works, degraded, and the reason names the
 * cause so the UI can say why.
 */
async function degradedKeywordFallback(
  env: Env,
  workspaceId: string,
  query: string,
  limit: number,
  offset: number,
  requestedStrategy: string,
  reason: string,
  userId: string | null,
): Promise<SearchOutcome> {
  const outcome = await keywordSearch(env, workspaceId, query, limit, offset, {
    strategy: requestedStrategy,
    userId,
  });
  return {
    ...outcome,
    degraded: true,
    reason,
  };
}

export interface RunSearchOpts {
  strategy: Strategy;
  rerank: boolean;
  userId: string | null;
}

/**
 * Full search dispatcher: keyword, semantic, hybrid, and adaptive.
 * Semantic and hybrid embed the query, query Vectorize filtered to this
 * workspace, fuse with RRF, and optionally rerank the fused top 20.
 */
export async function runSearch(
  env: Env,
  workspaceId: string,
  query: string,
  limit: number,
  offset: number,
  opts: RunSearchOpts,
): Promise<SearchOutcome> {
  const started = Date.now();
  const requestedStrategy = opts.strategy;
  const aclPrincipal = aclPrincipalFor(opts.userId);
  const ftsQuery = buildFtsQuery(query);
  const readBudget = await getBudgetStatus(env, workspaceId, "d1_reads");
  const budget = {
    name: "d1_reads",
    remaining: readBudget.remaining,
    limit: readBudget.limit,
    reset_at: readBudget.reset_at,
  };

  // Resolve the effective strategy and weights.
  let effective: "keyword" | "semantic" | "hybrid";
  let keywordWeight: number;
  let semanticWeight: number;
  let queryType = detectQueryType(query);
  if (requestedStrategy === "keyword") {
    effective = "keyword";
    keywordWeight = 1;
    semanticWeight = 0;
  } else if (requestedStrategy === "semantic") {
    effective = "semantic";
    keywordWeight = 0;
    semanticWeight = 1;
  } else if (requestedStrategy === "adaptive") {
    const routed = routeQuery(query);
    queryType = routed.query_type;
    effective = routed.strategy;
    keywordWeight = routed.keyword_weight;
    semanticWeight = routed.semantic_weight;
  } else {
    effective = "hybrid";
    keywordWeight = 0.5;
    semanticWeight = 0.5;
  }

  // Keyword (directly, or adaptive routed to keyword) is the phase 1 path.
  if (effective === "keyword") {
    return keywordSearch(env, workspaceId, query, limit, offset, {
      strategy: requestedStrategy,
      userId: opts.userId,
    });
  }

  if (ftsQuery === null) {
    return emptyOutcome(query, effective, requestedStrategy, queryType, keywordWeight, semanticWeight, budget, started);
  }

  // The vector side needs both bindings. Without them the search degrades
  // to keyword-only instead of failing.
  if (!env.AI || !env.VECTORS) {
    return degradedKeywordFallback(
      env,
      workspaceId,
      query,
      limit,
      offset,
      requestedStrategy,
      "Semantic search is unavailable in this environment (no AI or Vectorize binding), showing keyword results only",
      opts.userId,
    );
  }

  // Lazy backfill: chunks inserted before phase 2 (including the live
  // sample corpus) get vectors on the first semantic search of the
  // workspace. Capped and best effort; a skip never blocks the search.
  const backfill = await backfillMissingVectors(env, workspaceId);

  // Neuron budget check before embedding the query. Exhaustion degrades
  // to keyword-only with the reset time in the reason.
  const embedNeurons = estimateEmbedNeurons([query]);
  const { allowed, status } = await checkBudget(env, workspaceId, "neurons", embedNeurons);
  if (!allowed) {
    return degradedKeywordFallback(
      env,
      workspaceId,
      query,
      limit,
      offset,
      requestedStrategy,
      `Semantic search paused until ${status.reset_at}, showing keyword results only`,
      opts.userId,
    );
  }

  // D1 read pre-check for the keyword side (hybrid) and the detail fetch.
  const readEstimate = effective === "hybrid" ? FUSION_TOP_K + 1 : FUSION_TOP_K;
  const readCheck = await checkBudget(env, workspaceId, "d1_reads", readEstimate);
  if (!readCheck.allowed) {
    throw new ApiError(
      429,
      "budget_exceeded",
      `Daily d1_reads budget exhausted, try again after ${readCheck.status.reset_at}`,
    );
  }

  // The vector side (query embedding plus the Vectorize query) can fail
  // at runtime even when the bindings exist: the local AI binding needs
  // remote access, the remote model can error, Vectorize can reject a
  // query. Any such failure degrades to keyword-only instead of failing
  // the search; the detail is logged server-side, the user sees why.
  let queryEmbedding: number[];
  let semanticMatches: { chunk_id: string; semantic_rank: number; score: number }[];
  let embedMs = 0;
  let vectorMs = 0;
  let neuronsUsed = backfill.neurons;
  try {
    const embedStarted = Date.now();
    queryEmbedding = await embedQuery(env, query);
    embedMs = Date.now() - embedStarted;
    await recordUsage(env, workspaceId, "neurons", embedNeurons);
    neuronsUsed = embedNeurons + backfill.neurons;

    const vectorStarted = Date.now();
    semanticMatches = await queryVectors(env, queryEmbedding, workspaceId, FUSION_TOP_K);
    vectorMs = Date.now() - vectorStarted;
  } catch (err) {
    console.log(
      `Semantic search failed, falling back to keyword: ${err instanceof Error ? err.message : String(err)}`,
    );
    return degradedKeywordFallback(
      env,
      workspaceId,
      query,
      limit,
      offset,
      requestedStrategy,
      "Semantic search is unavailable right now, showing keyword results only",
      opts.userId,
    );
  }

  const fuseStarted = Date.now();
  let keywordRows: SearchRow[] = [];
  let keywordMs = 0;
  if (effective === "hybrid") {
    const kw = await runKeywordQuery(env, workspaceId, aclPrincipal, ftsQuery, FUSION_TOP_K, 0);
    keywordRows = kw.rows;
    keywordMs = kw.keywordMs;
  }

  // Fuse, or take the semantic ranking as-is for pure semantic search.
  let ordered: { chunk_id: string; keyword_rank: number | null; semantic_rank: number | null; rrf_score: number | null }[];
  if (effective === "hybrid") {
    ordered = fuseRrf(
      keywordRows.map((row, i) => ({ chunk_id: row.chunk_id, rank: i + 1 })),
      semanticMatches.map((m) => ({ chunk_id: m.chunk_id, rank: m.semantic_rank })),
      { k: RRF_K, keywordWeight, semanticWeight },
    );
  } else {
    ordered = semanticMatches.map((m) => ({
      chunk_id: m.chunk_id,
      keyword_rank: null,
      semantic_rank: m.semantic_rank,
      rrf_score: null,
    }));
  }

  // Rerank the fused (or semantic) top 20 when requested. The reranked
  // order replaces the top of the list; the rest keeps fused order.
  // A rerank budget shortfall skips reranking silently: the fused order
  // stands, and explain.reranked stays false.
  const rerankScores = new Map<string, number>();
  let reranked = false;
  if (opts.rerank && ordered.length > 0) {
    const candidates = ordered.slice(0, RERANK_TOP_N);
    const { details: rerankDetails } = await fetchChunkDetails(
      env,
      workspaceId,
      aclPrincipal,
      candidates.map((c) => c.chunk_id),
    );
    const contexts: string[] = [];
    const contextIds: string[] = [];
    for (const c of candidates) {
      const detail = rerankDetails.get(c.chunk_id);
      if (detail) {
        contexts.push(detail.text);
        contextIds.push(c.chunk_id);
      }
    }
    if (contexts.length > 0) {
      const rerankNeurons = estimateRerankNeurons(query, contexts);
      const rerankCheck = await checkBudget(env, workspaceId, "neurons", rerankNeurons);
      if (rerankCheck.allowed) {
        try {
          const hits = await rerank(env, query, contexts);
          await recordUsage(env, workspaceId, "neurons", rerankNeurons);
          neuronsUsed += rerankNeurons;
          const rerankedIds = hits.map((h) => contextIds[h.index]);
          for (const hit of hits) {
            rerankScores.set(contextIds[hit.index], Math.round(hit.score * 10_000) / 10_000);
          }
          // Candidates the reranker did not return keep their fused order
          // after the reranked ones.
          const returned = new Set(rerankedIds);
          const rest = candidates
            .map((c) => c.chunk_id)
            .filter((id) => !returned.has(id));
          const rerankedOrder = [...rerankedIds, ...rest];
          const byId = new Map(ordered.map((o) => [o.chunk_id, o]));
          ordered = [
            ...rerankedOrder.map((id) => byId.get(id)).filter((o): o is NonNullable<typeof o> => !!o),
            ...ordered.slice(RERANK_TOP_N),
          ];
          reranked = true;
        } catch (err) {
          console.log(`Rerank failed, keeping fused order: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // ACL re-check, in D1: fetch details for every fused candidate and keep
  // only the ones the caller may read. This is what keeps the total honest:
  // a query that matches only documents the caller cannot read reports
  // total 0, not a count of hidden documents. A stale vector id, or a
  // vector from another workspace, is dropped here too.
  const { details, aclMs } = await fetchChunkDetails(
    env,
    workspaceId,
    aclPrincipal,
    ordered.map((o) => o.chunk_id),
  );
  const readable = ordered.filter((o) => details.has(o.chunk_id));
  const fuseMs = Date.now() - fuseStarted;
  const page = readable.slice(offset, offset + limit);

  const bm25ById = new Map(keywordRows.map((row, i) => [row.chunk_id, row.bm25]));
  const keywordRankById = new Map(keywordRows.map((row, i) => [row.chunk_id, i + 1]));
  const results: SearchResultItem[] = [];
  let rowsRead = keywordRows.length + readable.length + 1;
  for (const entry of page) {
    const detail = details.get(entry.chunk_id);
    if (!detail) continue;
    results.push({
      chunk_id: detail.chunk_id,
      document_id: detail.document_id,
      collection_id: detail.collection_id,
      title: detail.title,
      snippet: buildSnippet(detail.text, query),
      keyword_rank: entry.keyword_rank ?? keywordRankById.get(entry.chunk_id) ?? null,
      semantic_rank: entry.semantic_rank,
      rrf_score: entry.rrf_score,
      rerank_score: rerankScores.get(entry.chunk_id) ?? null,
      bm25: bm25ById.get(entry.chunk_id) ?? null,
    });
  }
  await recordUsage(env, workspaceId, "d1_reads", rowsRead);
  if (workspaceId !== SAMPLE_WORKSPACE_ID && opts.userId) {
    await logAudit(env, workspaceId, opts.userId, "search", null, query.slice(0, 200));
  }
  const after = await getBudgetStatus(env, workspaceId, "d1_reads");
  const total = readable.length;
  return {
    query,
    mode: effective,
    degraded: false,
    results,
    total,
    latency_ms: Date.now() - started,
    explain: {
      query_type: queryType,
      strategy: requestedStrategy,
      keyword_weight: keywordWeight,
      semantic_weight: semanticWeight,
      neurons_used: neuronsUsed,
      reranked,
      latency: {
        keyword_ms: keywordMs,
        embed_ms: embedMs,
        vector_ms: vectorMs,
        fuse_ms: fuseMs,
        acl_ms: aclMs,
      },
    },
    budget: {
      name: "d1_reads",
      remaining: after.remaining,
      limit: after.limit,
      reset_at: after.reset_at,
    },
  };
}
