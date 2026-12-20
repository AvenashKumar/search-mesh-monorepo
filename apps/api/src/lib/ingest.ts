// Ingest flow, per docs/api-contract.md.
// The browser parses and chunks files; the server never parses file bytes.
// Limits: at most 200 chunks per request, at most 2,000 characters per
// chunk, at most 1 MB of chunk text per request. Small uploads (under 50
// chunks) are processed inline; larger ones go to the INGEST_QUEUE producer
// and are handled by the queue() consumer in src/index.ts.

import type { Env } from "../env";
import { ApiError, badRequest } from "./errors";
import {
  newId,
  nowMs,
  runBatched,
  sha256Hex,
  type JobRow,
} from "./db";
import { requireBudget, recordUsage } from "./budget";
import { aclPrincipalFor } from "./acl";
import { embedChunksBestEffort, type ChunkToEmbed } from "./embeddings";

export const MAX_CHUNKS_PER_REQUEST = 200;
export const MAX_CHUNK_CHARS = 2_000;
export const MAX_TOTAL_BYTES = 1_048_576; // 1 MB of chunk text
export const INLINE_CHUNK_LIMIT = 50;
// Titles and sources are stored and returned on every read, so they get
// caps of their own. Chunk text was already bounded; these were not, and
// one request could carry far more text in titles than in chunks.
export const MAX_TITLE_CHARS = 500;
export const MAX_SOURCE_CHARS = 2_048;
export const MAX_CHUNK_ORD = 100_000;

export interface IngestChunkInput {
  text: string;
  ord: number;
}

export interface IngestDocumentInput {
  title: string;
  source: string;
  chunks: IngestChunkInput[];
}

export interface IngestBody {
  collection_id: string;
  documents: IngestDocumentInput[];
}

export interface IngestQueueMessage {
  jobId: string;
  workspaceId: string;
  collectionId: string;
  documents: IngestDocumentInput[];
  ownerUserId: string | null;
}

export interface ValidationResult {
  ok: boolean;
  error?: { code: string; message: string };
  totalChunks: number;
  totalBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateIngestRequest(body: unknown): ValidationResult {
  if (!isRecord(body)) {
    return {
      ok: false,
      error: { code: "validation_error", message: "Request body must be a JSON object" },
      totalChunks: 0,
      totalBytes: 0,
    };
  }
  if (typeof body.collection_id !== "string" || body.collection_id.length === 0) {
    return {
      ok: false,
      error: { code: "validation_error", message: "collection_id is required" },
      totalChunks: 0,
      totalBytes: 0,
    };
  }
  if (!Array.isArray(body.documents) || body.documents.length === 0) {
    return {
      ok: false,
      error: { code: "validation_error", message: "documents must be a non-empty array" },
      totalChunks: 0,
      totalBytes: 0,
    };
  }
  let totalChunks = 0;
  let totalBytes = 0;
  const encoder = new TextEncoder();
  for (const doc of body.documents as unknown[]) {
    if (!isRecord(doc) || typeof doc.title !== "string" || doc.title.length === 0) {
      return {
        ok: false,
        error: { code: "validation_error", message: "Each document needs a non-empty title" },
        totalChunks,
        totalBytes,
      };
    }
    if (typeof doc.title === "string" && doc.title.length > MAX_TITLE_CHARS) {
      return { ok: false, error: { code: "validation_error", message: `Title exceeds ${MAX_TITLE_CHARS} characters` }, totalChunks, totalBytes };
    }
    if (typeof doc.source !== "string" || doc.source.length > MAX_SOURCE_CHARS) {
      return {
        ok: false,
        error: { code: "validation_error", message: `Each document needs a source string of at most ${MAX_SOURCE_CHARS} characters` },
        totalChunks,
        totalBytes,
      };
    }
    if (!Array.isArray(doc.chunks) || doc.chunks.length === 0) {
      return {
        ok: false,
        error: { code: "validation_error", message: "Each document needs at least one chunk" },
        totalChunks,
        totalBytes,
      };
    }
    for (const chunk of doc.chunks as unknown[]) {
      if (!isRecord(chunk) || typeof chunk.text !== "string") {
        return {
          ok: false,
          error: { code: "validation_error", message: "Each chunk needs a text string" },
          totalChunks,
          totalBytes,
        };
      }
      if (typeof chunk.ord !== "number" || !Number.isInteger(chunk.ord) || chunk.ord < 0 || chunk.ord > MAX_CHUNK_ORD) {
        return { ok: false, error: { code: "validation_error", message: "Each chunk needs an integer ord of 0 or more" }, totalChunks, totalBytes };
      }
      if (chunk.text.length > MAX_CHUNK_CHARS) {
        return {
          ok: false,
          error: {
            code: "validation_error",
            message: `Chunk exceeds ${MAX_CHUNK_CHARS.toLocaleString("en-US")} characters`,
          },
          totalChunks,
          totalBytes,
        };
      }
      totalChunks += 1;
      totalBytes += encoder.encode(chunk.text).length;
      if (totalChunks > MAX_CHUNKS_PER_REQUEST) {
        return {
          ok: false,
          error: {
            code: "validation_error",
            message: `At most ${MAX_CHUNKS_PER_REQUEST} chunks per request`,
          },
          totalChunks,
          totalBytes,
        };
      }
      if (totalBytes > MAX_TOTAL_BYTES) {
        return {
          ok: false,
          error: {
            code: "validation_error",
            message: "Chunk text exceeds 1 MB per request",
          },
          totalChunks,
          totalBytes,
        };
      }
    }
  }
  return { ok: true, totalChunks, totalBytes };
}

/** Content hash over the document title and chunk texts, for dedupe. */
export async function contentHashForDocument(doc: IngestDocumentInput): Promise<string> {
  const texts = doc.chunks
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((c) => c.text)
    .join("\n");
  return sha256Hex(`${doc.title}\n${texts}`);
}

/**
 * Insert one document, its chunks, and its FTS5 rows. The FTS table is an
 * external-content table, so each FTS row is inserted with the chunk's
 * rowid: INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM
 * chunks WHERE id = ?. Returns the new chunk ids and texts so the caller
 * can embed them (phase 2); chunks start embedded = 0 and are marked
 * embedded = 1 by the embedding step.
 */
export async function insertDocumentWithChunks(
  db: D1Database,
  workspaceId: string,
  collectionId: string,
  doc: IngestDocumentInput,
  contentHash: string,
  ownerUserId: string | null,
): Promise<{ documentId: string; newChunks: number; chunks: ChunkToEmbed[] }> {
  const documentId = newId();
  const createdAt = nowMs();
  const statements: D1PreparedStatement[] = [];
  statements.push(
    db
      .prepare(
        "INSERT INTO documents (id, workspace_id, collection_id, title, source, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(documentId, workspaceId, collectionId, doc.title, doc.source, contentHash, createdAt),
  );
  const principal = ownerUserId ? `user:${ownerUserId}` : "workspace";
  statements.push(
    db
      .prepare(
        "INSERT INTO document_acls (document_id, workspace_id, principal, permission) VALUES (?, ?, ?, 'read')",
      )
      .bind(documentId, workspaceId, principal),
  );
  const ordered = doc.chunks.slice().sort((a, b) => a.ord - b.ord);
  const insertedChunks: ChunkToEmbed[] = [];
  for (const chunk of ordered) {
    const chunkId = newId();
    insertedChunks.push({
      id: chunkId,
      document_id: documentId,
      collection_id: collectionId,
      text: chunk.text,
    });
    statements.push(
      db
        .prepare(
          "INSERT INTO chunks (id, workspace_id, document_id, collection_id, ord, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(chunkId, workspaceId, documentId, collectionId, chunk.ord, chunk.text, createdAt),
    );
    statements.push(
      db
        .prepare(
          "INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id = ?",
        )
        .bind(chunkId),
    );
  }
  await runBatched(db, statements);
  return { documentId, newChunks: ordered.length, chunks: insertedChunks };
}

export interface ProcessResult {
  doneChunks: number;
  newDocuments: number;
  skippedDocuments: number;
  rowsWritten: number;
}

/**
 * Process an ingest job: insert documents and chunks plus FTS rows inside
 * D1 batches, then mark the job done. On any failure mark the job failed
 * with the error and rethrow. Content-hash dedupe: a document whose
 * (workspace_id, content_hash) already exists is skipped and the existing
 * document id is reused.
 */
export async function processIngestDocuments(
  env: Env,
  opts: {
    workspaceId: string;
    collectionId: string;
    jobId: string;
    documents: IngestDocumentInput[];
    ownerUserId: string | null;
  },
): Promise<ProcessResult> {
  const { workspaceId, collectionId, jobId, documents, ownerUserId } = opts;
  const db = env.DB;
  const totalChunks = documents.reduce((n, d) => n + d.chunks.length, 0);
  try {
    await db
      .prepare("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ? AND workspace_id = ?")
      .bind(nowMs(), jobId, workspaceId)
      .run();
    let doneChunks = 0;
    let newDocuments = 0;
    let skippedDocuments = 0;
    let rowsWritten = 0;
    const newChunks: ChunkToEmbed[] = [];
    for (const doc of documents) {
      const hash = await contentHashForDocument(doc);
      // Dedupe only against a document the uploader may read. Without the
      // ACL check, re-uploading a document that exists but is hidden from
      // the uploader would silently skip the upload and reveal, through
      // the job counts, that a matching document exists.
      const existing = await db
        .prepare(
          `SELECT d.id FROM documents d WHERE d.workspace_id = ? AND d.content_hash = ?
           AND EXISTS (SELECT 1 FROM document_acls a WHERE a.document_id = d.id AND a.workspace_id = d.workspace_id AND a.principal IN (?, 'workspace'))`,
        )
        .bind(workspaceId, hash, aclPrincipalFor(ownerUserId))
        .first<{ id: string }>();
      if (existing) {
        skippedDocuments += 1;
        doneChunks += doc.chunks.length;
        continue;
      }
      const inserted = await insertDocumentWithChunks(
        db,
        workspaceId,
        collectionId,
        doc,
        hash,
        ownerUserId,
      );
      newDocuments += 1;
      doneChunks += inserted.newChunks;
      newChunks.push(...inserted.chunks);
      // One chunks row plus one FTS row per chunk, one documents row plus
      // one ACL row per document.
      rowsWritten += inserted.newChunks * 2 + 2;
    }
    // Phase 2: embed the new chunks and upsert their vectors. Best effort
    // and never fatal to the job: a failure or an exhausted neurons budget
    // leaves the chunks embedded = 0, and the lazy backfill in search
    // picks them up later. Runs for both the inline path and the queue
    // consumer, since both go through this function.
    await embedChunksBestEffort(env, workspaceId, newChunks);
    await db
      .prepare(
        "UPDATE jobs SET status = 'done', done_chunks = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
      )
      .bind(doneChunks, nowMs(), jobId, workspaceId)
      .run();
    if (rowsWritten > 0) {
      await recordUsage(env, workspaceId, "d1_writes", rowsWritten);
    }
    return { doneChunks, newDocuments, skippedDocuments, rowsWritten };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Ingest failed";
    try {
      await db
        .prepare(
          "UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
        )
        .bind(message.slice(0, 500), nowMs(), jobId, workspaceId)
        .run();
    } catch {
      // The job row update itself failed; there is nothing else to do.
    }
    throw err;
  }
}

/** Create a job row in status queued. */
export async function createJob(
  db: D1Database,
  workspaceId: string,
  collectionId: string,
  totalChunks: number,
): Promise<JobRow> {
  const now = nowMs();
  const job: JobRow = {
    id: newId(),
    workspace_id: workspaceId,
    collection_id: collectionId,
    status: "queued",
    total_chunks: totalChunks,
    done_chunks: 0,
    error: null,
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      "INSERT INTO jobs (id, workspace_id, collection_id, status, total_chunks, done_chunks, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      job.id,
      job.workspace_id,
      job.collection_id,
      job.status,
      job.total_chunks,
      job.done_chunks,
      job.error,
      job.created_at,
      job.updated_at,
    )
    .run();
  return job;
}

export async function getJob(
  db: D1Database,
  workspaceId: string,
  jobId: string,
): Promise<JobRow | null> {
  return db
    .prepare(
      "SELECT id, workspace_id, collection_id, status, total_chunks, done_chunks, error, created_at, updated_at FROM jobs WHERE id = ? AND workspace_id = ?",
    )
    .bind(jobId, workspaceId)
    .first<JobRow>();
}

/**
 * Validate and budget-check an ingest request, create the job, then either
 * process it inline (under 50 chunks) or hand it to the ingest queue.
 * Throws ApiError (400 validation, 429 budget) on refusal.
 */
export async function handleIngest(
  env: Env,
  workspaceId: string,
  collectionId: string,
  body: unknown,
  ownerUserId: string | null,
): Promise<JobRow> {
  const validation = validateIngestRequest(body);
  if (!validation.ok) {
    throw badRequest(
      validation.error?.code ?? "validation_error",
      validation.error?.message ?? "Invalid ingest request",
    );
  }
  const parsed = body as IngestBody;
  const documents = parsed.documents;
  // Worst-case rows written: one chunks row plus one FTS row per chunk,
  // one documents row per document, one job row.
  const estimatedWrites = validation.totalChunks * 2 + documents.length + 1;
  await requireBudget(env, workspaceId, "d1_writes", estimatedWrites);
  const job = await createJob(env.DB, workspaceId, collectionId, validation.totalChunks);
  if (validation.totalChunks < INLINE_CHUNK_LIMIT) {
    await processIngestDocuments(env, {
      workspaceId,
      collectionId,
      jobId: job.id,
      documents,
      ownerUserId,
    });
    const updated = await getJob(env.DB, workspaceId, job.id);
    return updated ?? job;
  }
  const message: IngestQueueMessage = {
    jobId: job.id,
    workspaceId,
    collectionId,
    documents,
    ownerUserId,
  };
  try {
    await env.INGEST_QUEUE.send(message);
  } catch {
    // Queue unavailable (local dev without a queue binding): fall back to
    // inline processing so the upload still completes.
    await processIngestDocuments(env, {
      workspaceId,
      collectionId,
      jobId: job.id,
      documents,
      ownerUserId,
    });
    const updated = await getJob(env.DB, workspaceId, job.id);
    return updated ?? job;
  }
  return job;
}
