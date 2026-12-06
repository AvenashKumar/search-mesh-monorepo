// Live latency smoke test for SearchMesh Phase 5.
//
// Hits the LIVE sample workspace (8 docs, about 20 stored vectors) with
// 20 queries x 5 strategies and records wall-clock latency plus the
// API-reported latency_ms. This is the live-latency companion to the
// offline BEIR benchmark: the offline run measures quality on thousands
// of documents, this measures what a real user feels on the live site.
//
// Vectorize cost is negligible: about 20 stored vectors, so each vector
// query bills roughly (20 + 1) x 384 dims, about 8k dims, 60 vector
// queries is under 0.5M of the 30M/month free allowance.
//
// Usage: node live-smoke.mjs   (writes live-smoke.json next to itself)

import { writeFile } from "node:fs/promises";

const BASE = "https://search.avenash-kumar.com";
const WORKSPACE = "sample";

const QUERIES = [
  "how does BM25 rank documents",
  "what is RRF",
  "how does Vectorize store vectors",
  "what are Durable Objects",
  "SQLite FTS5 full text search",
  "Cloudflare Workers",
  "queues for background work",
  "D1 database",
  "reciprocal rank fusion explained",
  "keyword search vs semantic search",
  "what is an embedding",
  "how do vectors find similar documents",
  "BM25 formula",
  "reranking search results",
  "hybrid search",
  "what is a chunk",
  "how does the crawler work",
  "workspace isolation",
  "budget limits neurons",
  "full text index",
];

const STRATEGIES = [
  { key: "keyword", strategy: "keyword", rerank: false },
  { key: "semantic", strategy: "semantic", rerank: false },
  { key: "hybrid", strategy: "hybrid", rerank: false },
  { key: "hybrid-rerank", strategy: "hybrid", rerank: true },
  { key: "adaptive", strategy: "adaptive", rerank: true },
];

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}
function mean(values) {
  return values.length === 0
    ? 0
    : values.reduce((a, b) => a + b, 0) / values.length;
}

const out = {
  run_at: new Date().toISOString(),
  workspace: WORKSPACE,
  base: BASE,
  queries: QUERIES.length,
  note: "Live latency smoke test on the public sample workspace (8 docs). Latency is wall-clock from this sandbox plus the API-reported latency_ms. Not comparable to the offline BEIR latency: tiny corpus, live Worker, network included.",
  strategies: {},
};

for (const spec of STRATEGIES) {
  const wall = [];
  const engine = [];
  let degraded = 0;
  let total = 0;
  for (const q of QUERIES) {
    const url = `${BASE}/api/workspaces/${WORKSPACE}/search?q=${encodeURIComponent(q)}&strategy=${spec.strategy}&rerank=${spec.rerank}&limit=10`;
    const t0 = Date.now();
    const res = await fetch(url);
    const ms = Date.now() - t0;
    if (!res.ok) {
      console.log(`${spec.key} ${JSON.stringify(q)}: HTTP ${res.status}`);
      degraded++;
      continue;
    }
    const body = await res.json();
    wall.push(ms);
    engine.push(body.latency_ms ?? 0);
    if (body.degraded) degraded++;
    total += body.total ?? 0;
  }
  out.strategies[spec.key] = {
    queries: QUERIES.length,
    degraded,
    mean_total_results: total / QUERIES.length,
    wall_latency_ms: {
      mean: Math.round(mean(wall)),
      p50: percentile(wall, 50),
      p95: percentile(wall, 95),
      max: Math.max(...wall),
    },
    engine_latency_ms: {
      mean: Math.round(mean(engine)),
      p50: percentile(engine, 50),
      p95: percentile(engine, 95),
      max: Math.max(...engine),
    },
  };
  console.log(
    `${spec.key}: wall p50 ${out.strategies[spec.key].wall_latency_ms.p50}ms p95 ${out.strategies[spec.key].wall_latency_ms.p95}ms, engine p95 ${out.strategies[spec.key].engine_latency_ms.p95}ms, degraded ${degraded}`,
  );
}

await writeFile(
  new URL("./live-smoke.json", import.meta.url),
  `${JSON.stringify(out, null, 2)}\n`,
);
console.log("wrote live-smoke.json");
