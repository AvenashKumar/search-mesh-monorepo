// Keyword search (phase 1): D1 FTS5 bm25().
// Every query filters on workspace_id, in both the count and the results
// query, so a search can never return another workspace's chunks. See
// src/search-isolation.test.ts for the proof.
// Snippets are plain text built from the chunk text: HTML tags are stripped
// and the client marks query terms, so no HTML is ever returned.

import type { Env } from "../env";
import { ApiError } from "./errors";
import { insertAudit } from "./db";
import { checkBudget, getBudgetStatus, recordUsage } from "./budget";
import { SAMPLE_WORKSPACE_ID } from "./access";

export const SEARCH_RESULTS_SQL = `SELECT c.id AS chunk_id, c.document_id, c.collection_id, c.text, d.title, bm25(chunks_fts) AS bm25
FROM chunks_fts
JOIN chunks c ON c.rowid = chunks_fts.rowid
JOIN documents d ON d.id = c.document_id
WHERE chunks_fts MATCH ? AND c.workspace_id = ?
ORDER BY bm25(chunks_fts)
LIMIT ? OFFSET ?`;

export const SEARCH_COUNT_SQL = `SELECT COUNT(*) AS total
FROM chunks_fts
JOIN chunks c ON c.rowid = chunks_fts.rowid
WHERE chunks_fts MATCH ? AND c.workspace_id = ?`;

export interface SearchResultItem {
  chunk_id: string;
  document_id: string;
  collection_id: string;
  title: string;
  snippet: string;
  keyword_rank: number;
  semantic_rank: null;
  rrf_score: null;
  bm25: number;
}

export interface SearchExplain {
  query_type: string;
  strategy: string;
  keyword_weight: number;
  semantic_weight: number;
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

/**
 * Build an FTS5 MATCH query from free text. Terms are Unicode letters and
 * numbers, each double-quoted so FTS5 syntax characters in the input cannot
 * change the query, joined with OR for recall.
 */
export function buildFtsQuery(query: string): string | null {
  const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  const unique = [...new Set(terms.map((t) => t.toLowerCase()))];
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
  if (ftsQuery === null) {
    return {
      query,
      mode: "keyword",
      degraded: false,
      results: [],
      total: 0,
      latency_ms: Date.now() - started,
      explain: {
        query_type: detectQueryType(query),
        strategy: opts.strategy,
        keyword_weight: 1,
        semantic_weight: 0,
        latency: { keyword_ms: 0, embed_ms: 0, vector_ms: 0, fuse_ms: 0, acl_ms: 0 },
      },
      budget: {
        name: "d1_reads",
        remaining: readBudget.remaining,
        limit: readBudget.limit,
        reset_at: readBudget.reset_at,
      },
    };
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
  const countRow = await env.DB.prepare(SEARCH_COUNT_SQL)
    .bind(ftsQuery, workspaceId)
    .first<{ total: number }>();
  const total = countRow?.total ?? 0;
  const rowsResult = await env.DB.prepare(SEARCH_RESULTS_SQL)
    .bind(ftsQuery, workspaceId, limit, offset)
    .all<SearchRow>();
  const rows = rowsResult.results ?? [];
  const keywordMs = Date.now() - started;
  // Rows read is an estimate from what D1 actually returned: one count row
  // plus one row per result. D1 does not report rows scanned.
  await recordUsage(env, workspaceId, "d1_reads", rows.length + 1);
  if (workspaceId !== SAMPLE_WORKSPACE_ID && opts.userId) {
    await insertAudit(env.DB, workspaceId, opts.userId, "search", null, query.slice(0, 200));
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
      bm25: row.bm25,
    })),
    total,
    latency_ms: Date.now() - started,
    explain: {
      query_type: detectQueryType(query),
      strategy: opts.strategy,
      keyword_weight: 1,
      semantic_weight: 0,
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
