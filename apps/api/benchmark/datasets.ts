/**
 * BEIR dataset loader for the SearchMesh Phase 5 benchmark suite.
 *
 * Downloads the canonical BEIR test sets (SciFact and NFCorpus) from
 * TU Darmstadt, extracts them, and parses corpus.jsonl, queries.jsonl,
 * and qrels/test.tsv into plain in-memory structures the runner can use.
 *
 * Only Node built-ins are used. Extraction shells out to the system
 * `unzip` binary, so no extra dependency is needed.
 *
 * Data layout on disk (dataDir is supplied by the caller):
 *
 *   <dataDir>/<name>.zip                  downloaded archive
 *   <dataDir>/<name>/<name>/corpus.jsonl  extracted corpus
 *   <dataDir>/<name>/<name>/queries.jsonl extracted queries
 *   <dataDir>/<name>/<name>/qrels/test.tsv extracted judgments
 *
 * The download is skipped when the extracted corpus.jsonl already exists.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type DatasetName = "scifact" | "nfcorpus";

export interface BeirDoc {
  id: string;
  title: string;
  text: string;
}

export interface BeirQuery {
  id: string;
  text: string;
}

export interface BeirDataset {
  name: DatasetName;
  docs: BeirDoc[];
  queries: BeirQuery[];
  qrels: Map<string, Map<string, number>>;
}

/** Canonical TU Darmstadt download URLs for the BEIR test sets. */
export const DATASET_URLS: Record<DatasetName, string> = {
  scifact: "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
  nfcorpus: "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nfcorpus.zip",
};

const QRELS_SPLIT = "test";

/**
 * Resolve the directory holding the extracted files for a dataset.
 * The TU Darmstadt zips extract to <name>/<name>/, but fall back to
 * <name>/ in case a mirror ships a single-level layout.
 */
function resolveExtractedDir(dataDir: string, name: DatasetName): string {
  const nested = path.join(dataDir, name, name);
  if (existsSync(path.join(nested, "corpus.jsonl"))) {
    return nested;
  }
  return path.join(dataDir, name);
}

function parseJsonLines(content: string, fileLabel: string): unknown[] {
  const rows: unknown[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") {
      continue;
    }
    try {
      rows.push(JSON.parse(line));
    } catch {
      throw new Error(`Malformed JSON on line ${i + 1} of ${fileLabel}`);
    }
  }
  return rows;
}

function requireString(value: unknown, field: string, fileLabel: string): string {
  if (typeof value !== "string") {
    throw new Error(`Malformed row in ${fileLabel}: missing or non-string field "${field}"`);
  }
  return value;
}

function parseCorpus(content: string, fileLabel: string): BeirDoc[] {
  const docs: BeirDoc[] = [];
  for (const row of parseJsonLines(content, fileLabel)) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new Error(`Malformed row in ${fileLabel}: expected a JSON object per line`);
    }
    const record = row as Record<string, unknown>;
    const id = requireString(record._id, "_id", fileLabel);
    const text = requireString(record.text, "text", fileLabel);
    const title = typeof record.title === "string" ? record.title : "";
    docs.push({ id, title, text });
  }
  return docs;
}

function parseQueries(content: string, fileLabel: string): Map<string, BeirQuery> {
  const queries = new Map<string, BeirQuery>();
  for (const row of parseJsonLines(content, fileLabel)) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new Error(`Malformed row in ${fileLabel}: expected a JSON object per line`);
    }
    const record = row as Record<string, unknown>;
    const id = requireString(record._id, "_id", fileLabel);
    const text = requireString(record.text, "text", fileLabel);
    queries.set(id, { id, text });
  }
  return queries;
}

function parseQrels(content: string, fileLabel: string): Map<string, Map<string, number>> {
  const qrels = new Map<string, Map<string, number>>();
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      throw new Error(`Malformed row on line ${i + 1} of ${fileLabel}: expected 3 tab-separated fields`);
    }
    const [queryId, docId, scoreText] = parts;
    // Skip the header row: query-id, corpus-id, score.
    if (queryId === "query-id" && docId === "corpus-id") {
      continue;
    }
    const score = Number(scoreText);
    if (!Number.isFinite(score)) {
      throw new Error(
        `Malformed row on line ${i + 1} of ${fileLabel}: score "${scoreText}" is not a number`,
      );
    }
    let perQuery = qrels.get(queryId);
    if (perQuery === undefined) {
      perQuery = new Map<string, number>();
      qrels.set(queryId, perQuery);
    }
    perQuery.set(docId, score);
  }
  return qrels;
}

async function downloadZip(url: string, zipPath: string, name: DatasetName): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to download ${name} dataset from ${url}: ${detail}`);
  }
  if (!response.ok) {
    throw new Error(
      `Failed to download ${name} dataset from ${url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  await writeFile(zipPath, buffer);
}

async function extractZip(zipPath: string, dataDir: string, name: DatasetName): Promise<void> {
  try {
    await execFileAsync("unzip", ["-o", "-q", zipPath, "-d", dataDir]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to extract ${name} dataset archive ${zipPath}: ${detail}`);
  }
}

/**
 * Load a BEIR dataset from dataDir, downloading the zip from TU Darmstadt
 * first unless the extracted corpus.jsonl is already present.
 *
 * Returns every corpus document, plus only the queries that appear in the
 * test qrels and have at least one judged-relevant document (score > 0).
 * The qrels map holds the graded scores for those queries only.
 *
 * Throws a clear Error when the download fails, a file is missing, or a
 * file is malformed.
 */
export async function loadDataset(name: DatasetName, dataDir: string): Promise<BeirDataset> {
  await mkdir(dataDir, { recursive: true });

  const extractedDir = resolveExtractedDir(dataDir, name);
  const corpusPath = path.join(extractedDir, "corpus.jsonl");
  const queriesPath = path.join(extractedDir, "queries.jsonl");
  const qrelsPath = path.join(extractedDir, "qrels", `${QRELS_SPLIT}.tsv`);

  if (!existsSync(corpusPath)) {
    const zipPath = path.join(dataDir, `${name}.zip`);
    await downloadZip(DATASET_URLS[name], zipPath, name);
    await extractZip(zipPath, dataDir, name);
  }

  // Re-resolve after extraction, the archive may use either layout.
  const dir = resolveExtractedDir(dataDir, name);
  const corpusFile = path.join(dir, "corpus.jsonl");
  const queriesFile = path.join(dir, "queries.jsonl");
  const qrelsFile = path.join(dir, "qrels", `${QRELS_SPLIT}.tsv`);

  let corpusContent: string;
  let queriesContent: string;
  let qrelsContent: string;
  try {
    corpusContent = await readFile(corpusFile, "utf-8");
  } catch {
    throw new Error(`Missing file for ${name} dataset: ${corpusFile}`);
  }
  try {
    queriesContent = await readFile(queriesFile, "utf-8");
  } catch {
    throw new Error(`Missing file for ${name} dataset: ${queriesFile}`);
  }
  try {
    qrelsContent = await readFile(qrelsFile, "utf-8");
  } catch {
    throw new Error(`Missing file for ${name} dataset: ${qrelsFile}`);
  }

  const docs = parseCorpus(corpusContent, corpusFile);
  const allQueries = parseQueries(queriesContent, queriesFile);
  const allQrels = parseQrels(qrelsContent, qrelsFile);

  // Keep only queries present in the test qrels with at least one
  // judged-relevant document, and only the qrels rows for those queries.
  const queries: BeirQuery[] = [];
  const qrels = new Map<string, Map<string, number>>();
  for (const [queryId, judged] of allQrels) {
    let hasRelevant = false;
    for (const score of judged.values()) {
      if (score > 0) {
        hasRelevant = true;
        break;
      }
    }
    if (!hasRelevant) {
      continue;
    }
    const query = allQueries.get(queryId);
    if (query === undefined) {
      continue;
    }
    queries.push(query);
    qrels.set(queryId, judged);
  }

  return { name, docs, queries, qrels };
}

/**
 * Split text into chunks of at most maxChars characters, breaking on a
 * word boundary where possible. A chunk is never split mid-word unless a
 * single word is longer than maxChars, in which case that word is split
 * at exactly maxChars. This mirrors the 2,000-character chunk size the
 * app uses when chunking uploads, so the runner chunks BEIR docs the
 * same way.
 */
export function chunkText(text: string, maxChars = 2000): string[] {
  if (maxChars <= 0) {
    throw new Error("chunkText: maxChars must be greater than 0");
  }
  if (text.length === 0) {
    return [];
  }

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    // Skip leading whitespace so no chunk starts with a space.
    while (start < text.length && /\s/.test(text[start])) {
      start++;
    }
    if (start >= text.length) {
      break;
    }
    if (text.length - start <= maxChars) {
      chunks.push(text.slice(start));
      break;
    }
    const end = start + maxChars;
    // Find the last whitespace at or before the limit, so the chunk
    // ends on a word boundary.
    let breakAt = -1;
    for (let i = end; i > start; i--) {
      if (/\s/.test(text[i])) {
        breakAt = i;
        break;
      }
    }
    if (breakAt === -1) {
      // No word boundary in range: one word exceeds maxChars, split it.
      chunks.push(text.slice(start, end));
      start = end;
    } else {
      chunks.push(text.slice(start, breakAt));
      start = breakAt + 1;
    }
  }
  return chunks;
}
