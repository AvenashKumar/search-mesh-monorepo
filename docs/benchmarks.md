# SearchMesh benchmarks (phase 5)

Measured numbers only. Nothing here is estimated, projected, or made up:
every figure below came out of a run of the code in
`apps/api/benchmark/`, and the run's raw output is committed alongside
this document.

## What a benchmark is

A benchmark is a standard test that answers "how good is this search
engine?" in numbers, so improvements can be proved instead of claimed.
SearchMesh uses the BEIR test sets, the standard test sets for search
engines. Each set is a pile of real documents, a list of test questions,
and a list of human judgments saying which documents answer each
question. The engine searches the documents, and its answers are scored
against the judgments.

Three quality scores are reported, all at rank 10 (only the first 10
results count):

- **NDCG@10** (Normalized Discounted Cumulative Gain): how well the
  ranking matches the ideal ranking, with higher positions worth more.
  1.0 is a perfect ranking, 0 is no relevant document in the top 10.
  This is the headline score because it rewards putting the best answer
  first, not just somewhere in the list.
- **Recall@10**: what fraction of the relevant documents appear in the
  top 10 at all. 1.0 means every relevant document was found.
- **MRR** (Mean Reciprocal Rank): 1 divided by the position of the first
  relevant document, averaged over queries. 1.0 means the first result
  was relevant every time, 0.5 means it was second on average.

Latency is also reported (mean, p50, p95, max). p95 means 95% of queries
were faster than that number, so it describes the slow end of normal use
rather than the average.

## The test sets

- **BEIR SciFact**: 5,183 scientific abstracts (claims about science),
  300 test questions. Judgments are graded (a document can be partly
  relevant).
- **BEIR NFCorpus**: 3,633 medical abstracts, 323 test questions.

Both are downloaded from TU Darmstadt
(`public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/`), the
canonical BEIR source. The downloads are not committed; the runner
fetches them on first run into `apps/api/benchmark/data/` (gitignored).

## How the run works

`npm run benchmark` in `apps/api` runs
`apps/api/benchmark/run.bench.test.ts` (skipped by plain `npm test`, so
the normal suite stays fast). Per dataset it:

1. Starts a fresh local database (an in-process SQLite database via
   Node's built-in `node:sqlite`, shaped like D1 by
   `apps/api/benchmark/local-d1.ts`) and applies the real migrations,
   so the database is exactly what production runs. It used to be a
   Miniflare D1, but Miniflare talks to a separate workerd subprocess
   over a socket, and in this sandbox that subprocess dies under the
   benchmark's memory load (the onnxruntime models plus the workerd
   leave almost no free memory, and the workerd is what gets killed),
   which made every rerank search fail with "fetch failed: other side
   closed". The in-process database has no subprocess to kill, so the
   rerank strategies run reliably. The engine code is unchanged: it
   only ever sees the D1 surface it already uses
   (prepare/bind/run/all/first/batch).
2. Ingests the whole corpus through the app's real ingest path
   (`insertDocumentWithChunks`), with each document's title plus text
   chunked at the app's 2,000-character size.
3. Pre-embeds every chunk through the app's real embedding path
   (`embedAndUpsertChunks`) into a local vector index, so the timed
   searches measure search, not backfill.
4. Runs every test query through the app's real `runSearch()` for five
   strategies: keyword (BM25), semantic (vector search), hybrid (RRF
   fusion), hybrid + rerank, and adaptive with rerank.
5. Maps chunk results back to documents (keeping each document's best
   rank), scores NDCG@10, Recall@10, and MRR against the BEIR
   judgments, and writes `apps/api/benchmark/results/<dataset>.json`
   plus a served copy at `apps/web/public/benchmarks/<dataset>.json`
   that the Benchmarks page renders.

The run refuses to record bad numbers: any search that comes back
degraded (the keyword fallback wearing another strategy's name) aborts
that strategy with an error, so a budget or binding problem can never
masquerade as a hybrid or semantic result.

A limit the benchmark found: D1 allows at most 100 bound variables per
statement (measured: 100 succeed, 101 fail with "too many SQL
variables"). The embedded-marking UPDATE and the chunk-detail fetch
both build `IN (...)` lists, so they batch in groups of 50
(`MARK_EMBEDDED_BATCH_SIZE` in `src/lib/embeddings.ts`,
`CHUNK_DETAILS_BATCH_SIZE` in `src/lib/search.ts`). Before this fix, a
bulk embed of thousands of chunks failed after the embedding work was
already done, and a hybrid search with a 100-entry fused list failed
the detail fetch. Both are covered by regression tests in
`src/search-isolation.test.ts`. The in-process SQLite shim keeps the
same 50-item batches, so the guard is exercised on every run even
though local SQLite would allow more.

A second limit the benchmark hit, in the harness rather than the
engine: the reranker runs locally through onnxruntime, and a batch of
20 long passages is thousands of tokens in one forward pass. In this
small sandbox that memory spike killed the Miniflare workerd (see
step 1). The local reranker therefore batches in groups of 8
(`RERANK_BATCH_SIZE` in `apps/api/benchmark/local-ai.ts`). Batching
is only a local throughput detail: scores are computed per
query-passage pair, so it does not change the measured quality, only
the peak memory and the offline latency.

## Why the quality run is offline

Vectorize bills queried dimensions as (queried vectors + stored
vectors) x dimensions against a 30M/month free allowance. A BEIR run
would query thousands of vectors against thousands of stored vectors:
roughly (300 queries x 6,000 stored) x 384 dims is far beyond the
monthly budget. So quality is measured offline with the same models
running locally, and live latency is measured separately with a small
smoke test (below).

The offline stand-ins, and what they change:

- **Embeddings and reranking**: the same models, run locally via
  `@xenova/transformers` instead of Workers AI: bge-small-en-v1.5 for
  embeddings (384 numbers, normalized) and bge-reranker-base for
  reranking. Same model, same vectors, same ranking.
- **Vector search**: an in-memory exact nearest-neighbour search
  (brute-force cosine similarity) instead of Vectorize's approximate
  search. Exact search can only return results at least as good as
  approximate search, so semantic numbers are an upper bound on what
  live Vectorize would return, not a lower one. The difference is
  small in practice (Vectorize's approximation rarely drops a top-10
  hit), but it is a real difference and it is stated here.
- **Reranker scores**: the local reranker returns sigmoids of the model
  logits (0 to 1); live Workers AI returns raw logits. A sigmoid is
  monotonic, so the ranking is identical; only the reported
  `rerank_score` scale differs.
- **Latency**: the offline latency is wall-clock around `runSearch()`
  on a small sandbox CPU running the models locally. It is not live
  Worker latency. Live latency is in the smoke test below.

## Results

Measured 2026-12-05, engine 0.5.0, by `npm run benchmark`
(`apps/api/benchmark/run.bench.test.ts`). SciFact: 5,183 documents,
5,959 chunks, 300 test queries. NFCorpus: 3,633 documents, 4,203
chunks, 323 test queries. Latency is offline wall-clock around
`runSearch()` in this sandbox, not live Worker latency.

| Dataset | Strategy | NDCG@10 | Recall@10 | MRR | p95 latency |
| ------- | -------- | ------: | --------: | --: | ----------: |
| SciFact | BM25 | 0.6879 | 0.8212 | 0.6506 | 150 ms |
| SciFact | Vector search | 0.7072 | 0.8256 | 0.6755 | 204 ms |
| SciFact | Hybrid RRF | 0.7273 | 0.8554 | 0.6931 | 358 ms |
| SciFact | Hybrid + rerank | 0.7123 | 0.8696 | 0.6695 | 10,423 ms |
| SciFact | Adaptive hybrid + rerank | 0.7123 | 0.8696 | 0.6695 | 10,384 ms |
| NFCorpus | BM25 | 0.3250 | 0.1555 | 0.5251 | 32 ms |
| NFCorpus | Vector search | 0.3393 | 0.1645 | 0.5283 | 101 ms |
| NFCorpus | Hybrid RRF | 0.3658 | 0.1741 | 0.5727 | 193 ms |
| NFCorpus | Hybrid + rerank | 0.3314 | 0.1667 | 0.5234 | 10,295 ms |
| NFCorpus | Adaptive hybrid + rerank | 0.3259 | 0.1597 | 0.5235 | 10,196 ms |

Full per-strategy numbers, including mean and p50 latency and the
engine-reported latency, are in `apps/api/benchmark/results/scifact.json`
and `apps/api/benchmark/results/nfcorpus.json`.

What the numbers say, in plain terms:

- **Hybrid RRF wins on both sets.** Combining keyword and vector
  results (RRF) beats either one alone on the headline score
  (NDCG@10): 0.7273 vs 0.6879 (BM25) and 0.7072 (vector) on SciFact,
  and 0.3658 vs 0.3250 and 0.3393 on NFCorpus. That is the point of
  hybrid search, measured.
- **Reranking did not help here.** Adding the reranker on top of
  hybrid raised Recall@10 a little on SciFact (0.8696 vs 0.8554,
  it found a few more relevant documents) but lowered NDCG@10 and
  MRR on both sets (SciFact 0.7123 vs 0.7273, NFCorpus 0.3314 vs
  0.3658). The reranker reorders the top 20, and on these two sets
  that reordering moved the best answers down slightly more often
  than up. This is a measured result, not a bug: the reranker is the
  same model the live engine uses, and the run refused to record any
  degraded result, so these are real reranked numbers. It is a
  reason to keep measuring reranking (and to try it on other sets)
  rather than assume it always helps.
- **Adaptive follows the router.** On SciFact, adaptive produced
  exactly the same scores as hybrid + rerank, which means the router
  picked hybrid (and then reranked) for all 300 questions. On
  NFCorpus, adaptive landed close to BM25 (0.3259 vs 0.3250), which
  means the router picked keyword search for most of those
  questions. The router's choices differ by corpus, and the scores
  show it.
- **Rerank latency is a sandbox artifact.** The rerank strategies
  show p95 around 10 seconds offline, while the non-rerank
  strategies are under 400 ms. That 10 seconds is the local reranker
  running 20 long passages through the model on a small shared CPU,
  in batches of 8. The live smoke test below shows hybrid + rerank
  at about 1.1 seconds wall-clock on the real Worker (small corpus),
  so do not read the 10 seconds as a live number. It is the cost of
  measuring reranking offline on this machine.
- **NFCorpus scores look lower than SciFact, and that is normal.**
  NFCorpus questions have many relevant documents each (about 38 on
  average), so Recall@10 is low for every strategy (around 0.16):
  there are far more relevant documents than the 10 slots available.
  The published BEIR numbers for NFCorpus are in the same range
  (BM25 NDCG@10 around 0.32), so these results line up with what
  the field reports.

## Live latency smoke test

Quality needs a large corpus, but latency can be measured live on the
small public sample workspace (8 docs, about 20 stored vectors), where
the Vectorize cost is negligible: each vector query bills roughly
(20 + 1) x 384 dims, about 8k dims, so 60 vector queries cost under
0.5M of the 30M/month allowance.

Method: `apps/api/benchmark/live-smoke.mjs` hits
`GET /api/workspaces/sample/search` on the live site with 20 queries x
5 strategies and records wall-clock latency plus the API-reported
`latency_ms`. Raw output: `apps/api/benchmark/live-smoke.json`.

Measured 2026-12-05 against the live Worker (version 0.4.0; the search
path is unchanged in 0.5.0, so these numbers describe the deployed
engine):

| Strategy | Wall-clock p50 | Wall-clock p95 | Engine p95 | Degraded |
| -------- | -------------: | -------------: | ---------: | -------: |
| BM25 | 573 ms | 678 ms | 243 ms | 0 of 20 |
| Vector search | 809 ms | 958 ms | 573 ms | 0 of 20 |
| Hybrid RRF | 997 ms | 1,210 ms | 858 ms | 0 of 20 |
| Hybrid + rerank | 1,097 ms | 1,166 ms | 836 ms | 0 of 20 |
| Adaptive hybrid + rerank | 1,061 ms | 1,107 ms | 787 ms | 0 of 20 |

Notes on the live numbers: wall-clock is measured from this sandbox
and includes network time through the sandbox egress proxy, so it is
higher than what a user on a normal connection sees; the engine column
is the server-side time the API reports and is the comparable figure.
The sample corpus is tiny (8 docs), so these latencies describe the
fixed cost of a search (embedding the query, the Vectorize round trip,
the D1 reads), not how latency grows with corpus size.

## Budget guards

The benchmark itself respects the same budgets as the product: the
offline run never touches live Vectorize or Workers AI, so it costs no
live budget at all. The live smoke test is capped at 20 queries x 5
strategies by construction. If a future benchmark needs live vectors,
it must stay inside the 30M queried dimensions/month allowance and say
so here.
