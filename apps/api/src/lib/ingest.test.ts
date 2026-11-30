// Ingest validation tests: the limits from docs/api-contract.md.

import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_CHARS,
  MAX_CHUNKS_PER_REQUEST,
  MAX_TOTAL_BYTES,
  contentHashForDocument,
  validateIngestRequest,
  type IngestDocumentInput,
} from "./ingest";

function doc(chunks: string[], title = "Doc"): IngestDocumentInput {
  return { title, source: "test", chunks: chunks.map((text, ord) => ({ text, ord })) };
}

function body(documents: IngestDocumentInput[]): unknown {
  return { collection_id: "col-1", documents };
}

describe("validateIngestRequest", () => {
  it("accepts a small valid upload", () => {
    const result = validateIngestRequest(body([doc(["hello world"])]));
    expect(result.ok).toBe(true);
    expect(result.totalChunks).toBe(1);
  });

  it("rejects more than 200 chunks", () => {
    const chunks = Array.from({ length: MAX_CHUNKS_PER_REQUEST + 1 }, () => "x");
    const result = validateIngestRequest(body([doc(chunks)]));
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("200");
  });

  it("accepts exactly 200 chunks", () => {
    const chunks = Array.from({ length: MAX_CHUNKS_PER_REQUEST }, () => "x");
    expect(validateIngestRequest(body([doc(chunks)])).ok).toBe(true);
  });

  it("rejects a chunk over 2,000 characters", () => {
    const result = validateIngestRequest(body([doc(["x".repeat(MAX_CHUNK_CHARS + 1)])]));
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("2,000");
  });

  it("accepts a chunk of exactly 2,000 characters", () => {
    const result = validateIngestRequest(body([doc(["x".repeat(MAX_CHUNK_CHARS)])]));
    expect(result.ok).toBe(true);
  });

  it("rejects more than 1 MB of chunk text", () => {
    // With 200 chunks of at most 2,000 ASCII chars the total stays under
    // 1 MB, so the byte limit only bites on multibyte text: a CJK character
    // is 1 string unit but 3 UTF-8 bytes, so 200 chunks of 2,000 of them
    // is 1.2 MB. (An emoji would not work here: it is 2 string units.)
    const many = Array.from({ length: 2 }, (_, i) =>
      doc(Array.from({ length: 100 }, () => "中".repeat(2000)), `Doc ${i}`),
    );
    const result = validateIngestRequest(body(many));
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("1 MB");
    expect(result.totalBytes).toBeGreaterThan(MAX_TOTAL_BYTES);
  });

  it("rejects a missing collection_id and empty documents", () => {
    expect(validateIngestRequest({ documents: [doc(["x"])] }).ok).toBe(false);
    expect(validateIngestRequest({ collection_id: "c", documents: [] }).ok).toBe(false);
    expect(validateIngestRequest(null).ok).toBe(false);
    expect(validateIngestRequest("nope").ok).toBe(false);
  });
});

describe("contentHashForDocument", () => {
  it("is stable for the same content and differs for different content", async () => {
    const a = await contentHashForDocument(doc(["hello", "world"]));
    const b = await contentHashForDocument(doc(["hello", "world"]));
    const c = await contentHashForDocument(doc(["hello", "mars"]));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
