// Phase 5 benchmark runner.
//
// Runs the engine's real runSearch() against the standard BEIR test sets
// (SciFact and NFCorpus) on a local in-process SQLite database (see
// local-d1.ts) with the real migrations, with the AI and Vectorize
// bindings shimmed to the same models running locally (see local-ai.ts
// and local-vectors.ts). Only measured numbers are written out, never
// estimates.
//
// Why offline: Vectorize bills queried dimensions as (queried + stored)
// x dims against a 30M/month free allowance, so running thousands of
// queries against a live Vectorize index with thousands of stored vectors
// would blow the monthly budget. The offline run uses the same embedding
// and reranker models and exact nearest-neighbour search instead of
// Vectorize's approximate search, so quality numbers are measured with the
// real models; live latency is measured separately with a small smoke test
// against the public sample workspace (see docs/benchmarks.md).
//
// How to run: npm run benchmark
// (sets RUN_BENCHMARKS=1; the file is skipped by plain `npm test` so the
// normal suite stays fast, because a full run takes a few hours on this
// small sandbox CPU: embedding a corpus is about 1,400 tokens a second
// and reranking 20 long passages takes several seconds per query).
// The run is resumable: a strategy whose partial result file already
// exists in apps/api/benchmark/results/ is loaded and skipped, so an
// interrupted run picks up where it left off instead of starting over.
//
// What it does, per dataset:
//   1. Fresh in-process SQLite database (local-d1.ts), real migrations,
//      one benchmark workspace.
//   2. Ingest the whole corpus through the app's real
//      insertDocumentWithChunks (title + text, chunked at 2,000 chars).
//   3. Pre-embed every chunk through the app's real embedAndUpsertChunks
//      into the local exact-NN index, so no search pays backfill costs.
//   4. Run every test query through the real runSearch() for five
//      strategies (keyword, semantic, hybrid, hybrid+rerank, adaptive
//      with rerank), map chunk results back to documents, and score
//      NDCG@10, Recall@10, and MRR against the BEIR judgments.
//   5. Write apps/api/benchmark/results/<dataset>.json (the committed
//      record) and a served copy at apps/web/public/benchmarks/<dataset>.json
//      that the Benchmarks page fetches and renders.
//
// A run fails loudly instead of recording bad numbers: any degraded
// outcome (keyword fallback instead of the requested strategy) aborts
// that strategy, so a budget or binding problem can never masquerade as
// a hybrid or semantic result.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createLocalD1, type LocalD1Database } from "./local-d1";
import type { Env } from "../src/env";
import { VERSION } from "../src/env";
import { getBudgetStatus } from "../src/lib/budget";
import {
  embedAndUpsertChunks,
  upsertChunkVectors,
  type ChunkToEmbed,
} from "../src/lib/embeddings";
import {
  contentHashForDocument,
  insertDocumentWithChunks,
} from "../src/lib/ingest";
import { runSearch, type Strategy } from "../src/lib/search";
import { chunkText, loadDataset, type BeirDataset, type DatasetName } from "./datasets";
import {
  CHECKPOINT_CHUNK_CHARS,
  chunkKey,
  loadCheckpoint,
  saveCheckpoint,
} from "./checkpoint";
import {
  createLocalAi,
  loadEmbedder,
  loadReranker,
  type LocalAi,
} from "./local-ai";
import { createLocalVectorIndex, type LocalVectorIndex } from "./local-vectors";
import { mrrAtK, ndcgAtK, recallAtK, summarize } from "./metrics";

const RUN = process.env.RUN_BENCHMARKS === "1";

const BENCHMARK_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(BENCHMARK_DIR, "data");
const RESULTS_DIR = path.join(BENCHMARK_DIR, "results");
const WEB_RESULTS_DIR = path.join(
  BENCHMARK_DIR,
  "..",
  "..",
  "web",
  "public",
  "benchmarks",
);
const MIGRATIONS_DIR = path.join(BENCHMARK_DIR, "..", "migrations");

// How many chunks a search may return before they are mapped back to
// documents. The fused candidate list is at most 100 (2 x FUSION_TOP_K),
// so 100 covers every candidate the engine can return.
const SEARCH_LIMIT = 100;
const METRIC_K = 10;

const DATASETS: DatasetName[] = ["scifact", "nfcorpus"];

interface StrategySpec {
  key: string;
  label: string;
  strategy: Strategy;
  rerank: boolean;
}

// The five rows the Benchmarks page shows. Adaptive is measured with
// rerank on, matching the page label "Adaptive hybrid + rerank": when the
// router picks keyword, rerank does not apply; when it picks hybrid, the
// fused top 20 are reranked.
const STRATEGIES: StrategySpec[] = [
  { key: "keyword", label: "BM25", strategy: "keyword", rerank: false },
  { key: "semantic", label: "Vector search", strategy: "semantic", rerank: false },
  { key: "hybrid", label: "Hybrid RRF", strategy: "hybrid", rerank: false },
  { key: "hybrid-rerank", label: "Hybrid + rerank", strategy: "hybrid", rerank: true },
  { key: "adaptive", label: "Adaptive hybrid + rerank", strategy: "adaptive", rerank: true },
];

export interface StrategyResult {
  key: string;
  label: string;
  strategy: Strategy;
  rerank: boolean;
  queries: number;
  ndcg_at_10: number;
  recall_at_10: number;
  mrr: number;
  latency_ms: { mean: number; p50: number; p95: number; max: number };
  engine_latency_ms: { mean: number; p50: number; p95: number; max: number };
}

export interface DatasetResult {
  dataset: DatasetName;
  dataset_source: string;
  documents: number;
  chunks: number;
  queries: number;
  engine_version: string;
  embedding_model: string;
  reranker_model: string;
  vector_index: string;
  run_at: string;
  method: string;
  strategies: Record<string, StrategyResult>;
}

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

/** Chunk results mapped back to documents, best rank first. */
function dedupeToDocuments(
  results: { document_id: string }[],
): string[] {
  const seen = new Set<string>();
  const docs: string[] = [];
  for (const r of results) {
    if (!seen.has(r.document_id)) {
      seen.add(r.document_id);
      docs.push(r.document_id);
    }
  }
  return docs;
}

describe.skipIf(!RUN)("phase 5 benchmarks (RUN_BENCHMARKS=1)", () => {
  let localAi: LocalAi;

  beforeAll(async () => {
    const started = Date.now();
    const [embedder, reranker] = await Promise.all([
      loadEmbedder(),
      loadReranker(),
    ]);
    localAi = createLocalAi(embedder, reranker);
    console.log(
      `Benchmark models loaded in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  }, 600_000);

  for (const datasetName of DATASETS) {
    describe(`dataset ${datasetName}`, () => {
      let localD1: LocalD1Database;
      let db: D1Database;
      let env: Env;
      let dataset: BeirDataset;
      let chunkCount = 0;
      let docIdMap: Map<string, string>;
      const workspaceId = `bench-${datasetName}`;
      const collectionId = `bench-${datasetName}-col`;
      const strategyResults = new Map<string, StrategyResult>();

      beforeAll(async () => {
        // In-process SQLite (see local-d1.ts) instead of Miniflare D1:
        // no workerd subprocess to die under the reranker's memory load.
        // Cast to D1Database: the shim implements the D1 surface the
        // engine uses (prepare/bind/run/all/first/batch).
        localD1 = createLocalD1();
        db = localD1 as unknown as D1Database;
        await applyMigrations(db);
        await db
          .prepare(
            "INSERT INTO workspaces (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
          )
          .bind(workspaceId, `Benchmark ${datasetName}`, "system", Date.now())
          .run();
        await db
          .prepare(
            "INSERT INTO collections (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)",
          )
          .bind(collectionId, workspaceId, `Benchmark ${datasetName} collection`, Date.now())
          .run();

        dataset = await loadDataset(datasetName, DATA_DIR);
        console.log(
          `${datasetName}: ${dataset.docs.length} docs, ${dataset.queries.length} test queries`,
        );

        // Ingest through the app's real path. The indexed text is the
        // title plus the body, the same way a BEIR document is usually
        // indexed, chunked at the app's 2,000-character size.
        const allChunks: ChunkToEmbed[] = [];
        const chunkKeys: string[] = [];
        // SearchMesh document id (random UUID) back to BEIR document id:
        // the engine returns UUIDs, the BEIR judgments use BEIR ids, so
        // results must be mapped back before scoring.
        docIdMap = new Map<string, string>();
        let done = 0;
        for (const doc of dataset.docs) {
          const texts = chunkText(`${doc.title}\n\n${doc.text}`, CHECKPOINT_CHUNK_CHARS);
          const input = {
            title: doc.title,
            source: `beir:${datasetName}:${doc.id}`,
            chunks: texts.map((text, ord) => ({ text, ord })),
          };
          const inserted = await insertDocumentWithChunks(
            db,
            workspaceId,
            collectionId,
            input,
            await contentHashForDocument(input),
            null,
          );
          allChunks.push(...inserted.chunks);
          docIdMap.set(inserted.documentId, doc.id);
          // inserted.chunks come back in ord order, so the j-th chunk
          // is chunk ord j of this document.
          inserted.chunks.forEach((_chunk, j) => {
            chunkKeys.push(chunkKey(doc.id, j));
          });
          done++;
          if (done % 1000 === 0) {
            console.log(`${datasetName}: ingested ${done}/${dataset.docs.length} docs`);
          }
        }
        chunkCount = allChunks.length;
        console.log(`${datasetName}: ingested ${chunkCount} chunks`);

        // Pre-embed every chunk into the local exact-NN index, so the
        // timed searches measure search, not backfill. A checkpoint from
        // an earlier run restores the vectors instead of re-embedding.
        const vectors: LocalVectorIndex = createLocalVectorIndex();
        env = { DB: db, AI: localAi, VECTORS: vectors } as unknown as Env;
        const chunkIdToKey = new Map(
          allChunks.map((chunk, i) => [chunk.id, chunkKeys[i]]),
        );
        const checkpoint = await loadCheckpoint(DATA_DIR, datasetName, chunkCount);
        if (checkpoint) {
          const orderedVectors: number[][] = [];
          for (let i = 0; i < allChunks.length; i++) {
            const found = checkpoint.get(chunkKeys[i]);
            if (!found) {
              throw new Error(
                `${datasetName}: checkpoint is missing the vector for chunk ${chunkKeys[i]}`,
              );
            }
            orderedVectors.push(found);
          }
          await upsertChunkVectors(env, workspaceId, allChunks, orderedVectors);
          // Mark embedded in groups of 50: D1 allows at most 100 bound
          // variables per statement (see MARK_EMBEDDED_BATCH_SIZE).
          for (let i = 0; i < allChunks.length; i += 50) {
            const batch = allChunks.slice(i, i + 50);
            const placeholders = batch.map(() => "?").join(", ");
            await env.DB.prepare(
              `UPDATE chunks SET embedded = 1 WHERE workspace_id = ? AND id IN (${placeholders})`,
            )
              .bind(workspaceId, ...batch.map((c) => c.id))
              .run();
          }
          console.log(
            `${datasetName}: restored ${allChunks.length} vectors from checkpoint, skipping embedding`,
          );
        } else {
          const embedStarted = Date.now();
          const embedded = await embedAndUpsertChunks(env, workspaceId, allChunks);
          console.log(
            `${datasetName}: embedded ${embedded.embedded} chunks in ${((Date.now() - embedStarted) / 1000).toFixed(1)}s`,
          );
          await saveCheckpoint(DATA_DIR, datasetName, vectors, chunkIdToKey);
          console.log(`${datasetName}: saved vector checkpoint`);
        }
        const neurons = await getBudgetStatus(env, workspaceId, "neurons");
        console.log(
          `${datasetName}: neurons used by ingest: ${neurons.used} of ${neurons.limit}`,
        );
        const embeddedRow = await db
          .prepare(
            "SELECT COUNT(*) AS n FROM chunks WHERE workspace_id = ? AND embedded = 1",
          )
          .bind(workspaceId)
          .first<{ n: number }>();
        if ((embeddedRow?.n ?? 0) !== chunkCount) {
          throw new Error(
            `${datasetName}: only ${embeddedRow?.n ?? 0} of ${chunkCount} chunks marked embedded`,
          );
        }
      }, 3_600_000);

      afterAll(async () => {
        // Close the in-process database first, even when the run failed
        // partway.
        if (localD1) localD1.close();
        if (strategyResults.size !== STRATEGIES.length) {
          throw new Error(
            `${datasetName}: only ${strategyResults.size} of ${STRATEGIES.length} strategies finished, not writing a combined results file`,
          );
        }
        const strategies: Record<string, StrategyResult> = {};
        for (const spec of STRATEGIES) {
          const result = strategyResults.get(spec.key);
          if (!result) throw new Error(`${datasetName}: missing result for ${spec.key}`);
          strategies[spec.key] = result;
        }
        const combined: DatasetResult = {
          dataset: datasetName,
          dataset_source: `BEIR ${datasetName}, TU Darmstadt zip (public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/${datasetName}.zip), test split`,
          documents: dataset.docs.length,
          chunks: chunkCount,
          queries: dataset.queries.length,
          engine_version: VERSION,
          embedding_model: "Xenova/bge-small-en-v1.5 (Workers AI @cf/baai/bge-small-en-v1.5, 384-d, normalized)",
          reranker_model: "Xenova/bge-reranker-base (Workers AI @cf/baai/bge-reranker-base)",
          vector_index:
            "In-memory exact cosine nearest neighbour (offline stand-in for Vectorize approximate search; same embedding model, same vectors)",
          run_at: new Date().toISOString(),
          method:
            "Offline run of the engine's real runSearch() on a local in-process SQLite database (node:sqlite, D1-shaped shim) with the real migrations. Quality (NDCG@10, Recall@10, MRR) is measured on the BEIR test queries against the BEIR judgments; latency is wall-clock around runSearch() in this sandbox, not live Worker latency.",
          strategies,
        };
        await mkdir(RESULTS_DIR, { recursive: true });
        await mkdir(WEB_RESULTS_DIR, { recursive: true });
        const json = `${JSON.stringify(combined, null, 2)}\n`;
        await writeFile(path.join(RESULTS_DIR, `${datasetName}.json`), json);
        await writeFile(path.join(WEB_RESULTS_DIR, `${datasetName}.json`), json);
        console.log(`${datasetName}: wrote results/${datasetName}.json`);
      });

      for (const spec of STRATEGIES) {
        it(`strategy ${spec.key} (${spec.label})`, async () => {
          // Resume: a partial written by an earlier run is loaded and
          // the strategy is skipped, so an interrupted run picks up
          // where it left off.
          const partialPath = path.join(
            RESULTS_DIR,
            `${datasetName}-${spec.key}.partial.json`,
          );
          if (existsSync(partialPath)) {
            const resumed = JSON.parse(
              await readFile(partialPath, "utf-8"),
            ) as StrategyResult;
            strategyResults.set(spec.key, resumed);
            console.log(
              `${datasetName} ${spec.key}: resumed from ${partialPath} (NDCG@10 ${resumed.ndcg_at_10}, p95 ${resumed.latency_ms.p95}ms)`,
            );
            return;
          }
          const ndcg: number[] = [];
          const recall: number[] = [];
          const mrr: number[] = [];
          const latencies: number[] = [];
          const engineLatencies: number[] = [];
          let degraded = 0;
          let totalResults = 0;
          const reasons = new Map<string, number>();
          for (let i = 0; i < dataset.queries.length; i++) {
            const query = dataset.queries[i];
            const started = Date.now();
            let outcome: Awaited<ReturnType<typeof runSearch>> | null = null;
            // A D1 call can fail transiently under sandbox load (the
            // Miniflare workerd this used to run on would die this way;
            // the in-process SQLite shim does not drop calls, but the
            // retry is kept as a safety net). Retry a few times before
            // giving up on the query.
            let lastError: unknown = null;
            for (let attempt = 1; attempt <= 3 && !outcome; attempt++) {
              try {
                outcome = await runSearch(env, workspaceId, query.text, SEARCH_LIMIT, 0, {
                  strategy: spec.strategy,
                  rerank: spec.rerank,
                  userId: null,
                });
              } catch (err) {
                lastError = err;
                const msg = (err as Error).message ?? "";
                const transient =
                  msg.includes("fetch failed") || msg.includes("other side closed");
                if (!transient || attempt === 3) {
                  const cause = (err as Error & { cause?: unknown }).cause;
                  console.log(
                    `${datasetName} ${spec.key}: query ${i + 1}/${dataset.queries.length} (${query.id}) threw after ${attempt} attempt(s): ${msg}; cause: ${cause instanceof Error ? `${cause.message} (${cause.constructor.name})` : String(cause)}`,
                  );
                  console.log((err as Error).stack ?? "(no stack)");
                  throw err;
                }
                console.log(
                  `${datasetName} ${spec.key}: query ${i + 1}/${dataset.queries.length} (${query.id}) attempt ${attempt} hit a transient D1 drop (${msg}), retrying`,
                );
              }
            }
            if (!outcome) throw lastError;
            latencies.push(Date.now() - started);
            engineLatencies.push(outcome.latency_ms);
            totalResults += outcome.results.length;
            if (outcome.degraded) {
              degraded++;
              const reason = outcome.reason ?? "unknown";
              reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
              continue;
            }
            // The engine returns SearchMesh document ids (random UUIDs);
            // the BEIR judgments use BEIR document ids. Map back before
            // scoring, or every metric is 0 because the ids never
            // intersect.
            const docIds = dedupeToDocuments(outcome.results).map(
              (id) => docIdMap.get(id) ?? id,
            );
            const relevant =
              dataset.qrels.get(query.id) ?? new Map<string, number>();
            const relevantSet = new Set(
              [...relevant.entries()]
                .filter(([, score]) => score > 0)
                .map(([id]) => id),
            );
            ndcg.push(ndcgAtK(docIds, relevant, METRIC_K));
            recall.push(recallAtK(docIds, relevantSet, METRIC_K));
            mrr.push(mrrAtK(docIds, relevantSet, METRIC_K));
            if ((i + 1) % 100 === 0) {
              console.log(
                `${datasetName} ${spec.key}: ${i + 1}/${dataset.queries.length} queries`,
              );
            }
          }
          // A degraded outcome is the keyword fallback wearing another
          // strategy's name. Recording it would be a made-up number, so
          // the run fails instead.
          if (degraded > 0) {
            throw new Error(
              `${datasetName} ${spec.key}: ${degraded} of ${dataset.queries.length} queries came back degraded (${[...reasons.entries()].map(([r, n]) => `${n}x ${r}`).join("; ")}). Refusing to record fallback numbers as ${spec.label} results.`,
            );
          }
          // Guard against a silent scoring failure: if searches returned
          // results but recall is 0, the document ids are not matching
          // the judgments (for example, the UUID-to-BEIR mapping broke),
          // and recording zeros would be a made-up result.
          if (totalResults === 0) {
            throw new Error(
              `${datasetName} ${spec.key}: searches returned no results at all for ${dataset.queries.length} queries. Refusing to record an empty run.`,
            );
          }
          if (summarize(recall).mean === 0) {
            throw new Error(
              `${datasetName} ${spec.key}: recall is 0 across ${dataset.queries.length} queries despite ${totalResults} results returned. The result document ids are probably not matching the BEIR judgments. Refusing to record zeros.`,
            );
          }
          const latencySummary = summarize(latencies);
          const engineSummary = summarize(engineLatencies);
          const result: StrategyResult = {
            key: spec.key,
            label: spec.label,
            strategy: spec.strategy,
            rerank: spec.rerank,
            queries: dataset.queries.length,
            ndcg_at_10: Number(summarize(ndcg).mean.toFixed(4)),
            recall_at_10: Number(summarize(recall).mean.toFixed(4)),
            mrr: Number(summarize(mrr).mean.toFixed(4)),
            latency_ms: {
              mean: Math.round(latencySummary.mean),
              p50: latencySummary.p50,
              p95: latencySummary.p95,
              max: latencySummary.max,
            },
            engine_latency_ms: {
              mean: Math.round(engineSummary.mean),
              p50: engineSummary.p50,
              p95: engineSummary.p95,
              max: engineSummary.max,
            },
          };
          strategyResults.set(spec.key, result);
          await mkdir(RESULTS_DIR, { recursive: true });
          await writeFile(
            path.join(RESULTS_DIR, `${datasetName}-${spec.key}.partial.json`),
            `${JSON.stringify(result, null, 2)}\n`,
          );
          console.log(
            `${datasetName} ${spec.key}: NDCG@10 ${result.ndcg_at_10}, Recall@10 ${result.recall_at_10}, MRR ${result.mrr}, p95 ${result.latency_ms.p95}ms`,
          );
        }, 7_200_000);
      }
    });
  }
});
