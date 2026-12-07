// Vector checkpoint for the Phase 5 benchmark runner.
//
// Embedding a corpus takes about half an hour on the sandbox CPU, and a
// killed run would otherwise redo it. After a successful embed, the
// vectors are saved to the gitignored data dir, keyed by the stable
// "<BEIR doc id>:<chunk ord>" (chunk ids themselves are random per run,
// so they cannot be the key). On a later run the checkpoint is validated
// (dataset, model, chunk size, and full coverage) and the vectors are
// upserted under the new chunk ids instead of re-embedding. Written via
// a temp file plus rename, so a kill mid-write can never leave a
// half-written checkpoint behind.

import { rename, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { WORKERS_EMBEDDING_MODEL } from "./local-ai";
import type { LocalVectorIndex } from "./local-vectors";
import type { DatasetName } from "./datasets";

export const CHECKPOINT_CHUNK_CHARS = 2000;

export interface VectorCheckpoint {
  dataset: DatasetName;
  model: string;
  chunkChars: number;
  vectors: { key: string; values: number[] }[];
}

/** Stable key for a chunk: the BEIR document id plus its chunk ordinal. */
export function chunkKey(docId: string, ord: number): string {
  return `${docId}:${ord}`;
}

export function checkpointPath(dataDir: string, datasetName: DatasetName): string {
  return path.join(dataDir, `${datasetName}-vectors.json`);
}

/**
 * Load a checkpoint, returning the vectors by chunk key, or null when
 * there is none, it does not match this run, or it is incomplete or
 * unreadable. A null always means "embed normally": a bad checkpoint
 * never fails the run.
 */
export async function loadCheckpoint(
  dataDir: string,
  datasetName: DatasetName,
  chunkCount: number,
): Promise<Map<string, number[]> | null> {
  const file = checkpointPath(dataDir, datasetName);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(await readFile(file, "utf-8")) as VectorCheckpoint;
    if (
      parsed.dataset !== datasetName ||
      parsed.model !== WORKERS_EMBEDDING_MODEL ||
      parsed.chunkChars !== CHECKPOINT_CHUNK_CHARS ||
      !Array.isArray(parsed.vectors) ||
      parsed.vectors.length !== chunkCount
    ) {
      return null;
    }
    const byKey = new Map<string, number[]>();
    for (const entry of parsed.vectors) {
      if (
        typeof entry.key !== "string" ||
        !Array.isArray(entry.values) ||
        entry.values.length !== 384
      ) {
        return null;
      }
      byKey.set(entry.key, entry.values);
    }
    if (byKey.size !== chunkCount) return null;
    return byKey;
  } catch {
    return null;
  }
}

/**
 * Save the index's vectors keyed by chunk key. chunkIdToKey maps each
 * stored vector id to its stable "<doc id>:<ord>" key.
 */
export async function saveCheckpoint(
  dataDir: string,
  datasetName: DatasetName,
  vectors: LocalVectorIndex,
  chunkIdToKey: Map<string, string>,
): Promise<void> {
  const entries = vectors.entries();
  const out: VectorCheckpoint = {
    dataset: datasetName,
    model: WORKERS_EMBEDDING_MODEL,
    chunkChars: CHECKPOINT_CHUNK_CHARS,
    vectors: entries.map((item) => ({
      key: chunkIdToKey.get(item.id) ?? item.id,
      // 6 decimals is plenty for cosine similarity and keeps the file
      // small (about 18MB for SciFact instead of 46MB).
      values: item.values.map((v) => Math.round(v * 1e6) / 1e6),
    })),
  };
  const tmp = `${checkpointPath(dataDir, datasetName)}.tmp`;
  await writeFile(tmp, JSON.stringify(out));
  await rename(tmp, checkpointPath(dataDir, datasetName));
}
