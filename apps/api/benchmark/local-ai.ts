// Local AI shims for the SearchMesh phase 5 benchmark suite.
//
// The benchmark runs the engine locally (Miniflare D1) instead of against
// live Workers AI and Vectorize, because Vectorize bills queried dimensions
// as (queried + stored) x dims against a 30M/month free allowance, so a
// large live benchmark would blow the monthly budget. These shims run the
// SAME models locally via @xenova/transformers, so benchmark numbers reflect
// the real models: bge-small-en-v1.5 for embeddings (384-d, normalized)
// and bge-reranker-base for reranking.
//
// The runner drops the object from createLocalAi() into the engine's Env as
// env.AI and the object from createLocalVectorIndex() in as env.VECTORS,
// then calls the app's real runSearch(). Both shims match the exact shapes
// the engine expects (see src/lib/embeddings.ts).
//
// Model cache: downloads go to apps/api/benchmark/model-cache/ (set via
// env.cacheDir below), never /tmp, which is only 512MB. The quantized
// models are about 316MB in total (embedder about 33MB, reranker about
// 267MB). The directory is gitignored.

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  pipeline,
} from "@xenova/transformers";

/** Directory the local models are downloaded to and cached in. */
export const MODEL_CACHE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "model-cache",
);

// Point the transformers cache at the benchmark directory, not /tmp.
env.cacheDir = MODEL_CACHE_DIR;

export const EMBEDDING_MODEL_ID = "Xenova/bge-small-en-v1.5";
export const RERANKER_MODEL_ID = "Xenova/bge-reranker-base";

/** Model strings the engine passes to env.AI.run (see embeddings.ts). */
export const WORKERS_EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const WORKERS_RERANKER_MODEL = "@cf/baai/bge-reranker-base";

const EMBED_BATCH_SIZE = 32;
// Small rerank batches on purpose. A batch of 20 long chunks (about
// 400 tokens each) is 8,000-plus tokens through the reranker in one
// forward pass, and onnxruntime's activation memory for that batch is
// large in this small sandbox. Batching is only a local throughput
// detail: scores are computed per query-passage pair, so smaller
// batches do not change the measured quality, only the peak memory
// (and a little latency). 8 is the balance used for this run.
const RERANK_BATCH_SIZE = 8;

export interface LocalEmbedder {
  embed(texts: string[]): Promise<number[][]>;
}

export interface LocalReranker {
  rerank(query: string, passages: string[]): Promise<number[]>;
}

/**
 * Load Xenova/bge-small-en-v1.5 once (feature-extraction pipeline, mean
 * pooling, normalized). embed() returns one 384-d normalized vector per
 * input text, in input order, batching internally in groups of 32.
 */
export async function loadEmbedder(): Promise<LocalEmbedder> {
  // Pooling and normalization are passed at call time below; the
  // pipeline creation options type does not accept them.
  const extractor = await pipeline("feature-extraction", EMBEDDING_MODEL_ID);
  return {
    async embed(texts: string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
        const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
        const result = await extractor(batch, {
          pooling: "mean",
          normalize: true,
        });
        const rows = result.tolist() as number[][];
        out.push(...rows);
      }
      return out;
    },
  };
}

/** Logistic sigmoid, turning a reranker logit into a 0 to 1 score. */
function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/**
 * Load Xenova/bge-reranker-base once (AutoTokenizer plus
 * AutoModelForSequenceClassification). rerank() returns one relevance score
 * per passage, in input order, batching internally in groups of 20.
 * Scores are sigmoids of the model logits, so higher means more relevant.
 */
export async function loadReranker(): Promise<LocalReranker> {
  const tokenizer = await AutoTokenizer.from_pretrained(RERANKER_MODEL_ID);
  const model = await AutoModelForSequenceClassification.from_pretrained(
    RERANKER_MODEL_ID,
  );
  return {
    async rerank(query: string, passages: string[]): Promise<number[]> {
      const scores: number[] = [];
      for (let i = 0; i < passages.length; i += RERANK_BATCH_SIZE) {
        const batch = passages.slice(i, i + RERANK_BATCH_SIZE);
        const queries = new Array<string>(batch.length).fill(query);
        // NOTE: the options-object form is required here. A second
        // positional argument to the tokenizer call is silently ignored,
        // and every pair would then score identically.
        const inputs = await tokenizer(queries, {
          text_pair: batch,
          padding: true,
          truncation: true,
        });
        const { logits } = await model(inputs);
        const rows = logits.tolist() as number[][];
        for (const row of rows) scores.push(sigmoid(row[0]));
      }
      return scores;
    },
  };
}

export interface LocalAi {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/**
 * An object shaped like the Workers AI binding, so it can be dropped into
 * the engine's Env as env.AI. Handles exactly the two call shapes the
 * engine uses (see src/lib/embeddings.ts):
 *
 * (a) embedTexts calls run("@cf/baai/bge-small-en-v1.5", { text: string[] })
 *     and expects { data: number[][] }.
 * (b) rerank calls run("@cf/baai/bge-reranker-base", { query, contexts:
 *     [{ text }], top_k }) and expects { response: [{ id, score }] } where
 *     id is the index into contexts and the array is sorted best first.
 *
 * Throws a clear Error for any other model string.
 */
export function createLocalAi(
  embedder: LocalEmbedder,
  reranker: LocalReranker,
): LocalAi {
  return {
    async run(
      model: string,
      inputs: Record<string, unknown>,
    ): Promise<unknown> {
      if (model === WORKERS_EMBEDDING_MODEL) {
        const rawText = inputs.text;
        const texts = Array.isArray(rawText)
          ? (rawText as string[])
          : [rawText as string];
        const data = await embedder.embed(texts);
        return { data };
      }
      if (model === WORKERS_RERANKER_MODEL) {
        const query = inputs.query as string;
        const contexts = inputs.contexts as { text: string }[];
        const topK =
          typeof inputs.top_k === "number" ? inputs.top_k : contexts.length;
        const scores = await reranker.rerank(
          query,
          contexts.map((c) => c.text),
        );
        const response = scores
          .map((score, id) => ({ id, score }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
        return { response };
      }
      throw new Error(
        `Unsupported model for local AI shim: ${model}. ` +
          `Supported models are ${WORKERS_EMBEDDING_MODEL} and ${WORKERS_RERANKER_MODEL}.`,
      );
    },
  };
}
