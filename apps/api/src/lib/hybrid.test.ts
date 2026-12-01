// Phase 2 unit tests: RRF fusion, weighted RRF, the adaptive router, and
// the neuron cost estimates. No Worker or D1 needed here; the live-D1
// semantic isolation and degraded-fallback proofs are in
// src/search-isolation.test.ts.

import { describe, expect, it } from "vitest";
import {
  RRF_K,
  fuseRrf,
  routeQuery,
} from "./search";
import {
  NEURONS_PER_MILLION_TOKENS_EMBED,
  NEURONS_PER_MILLION_TOKENS_RERANK,
  estimateEmbedNeurons,
  estimateRerankNeurons,
  estimateTokensForChars,
  vectorMetadata,
} from "./embeddings";

describe("fuseRrf", () => {
  it("fuses two lists with k=60 and ranks shared results first", () => {
    const fused = fuseRrf(
      [
        { chunk_id: "a", rank: 1 },
        { chunk_id: "b", rank: 2 },
      ],
      [
        { chunk_id: "b", rank: 1 },
        { chunk_id: "c", rank: 2 },
      ],
      { keywordWeight: 0.5, semanticWeight: 0.5 },
    );
    expect(fused[0].chunk_id).toBe("b");
    expect(fused[0].keyword_rank).toBe(2);
    expect(fused[0].semantic_rank).toBe(1);
    expect(fused[0].rrf_score).toBeCloseTo(
      0.5 * (1 / 62) + 0.5 * (1 / 61),
      6,
    );
    expect(fused.map((f) => f.chunk_id)).toEqual(["b", "a", "c"]);
  });

  it("uses k=60 by default", () => {
    expect(RRF_K).toBe(60);
    const fused = fuseRrf([{ chunk_id: "a", rank: 1 }], [], { keywordWeight: 1, semanticWeight: 0 });
    expect(fused[0].rrf_score).toBeCloseTo(1 / 61, 6);
  });

  it("weights the sides: a keyword-heavy fusion favours the keyword leader", () => {
    const keywordHeavy = fuseRrf(
      [{ chunk_id: "a", rank: 1 }],
      [{ chunk_id: "b", rank: 1 }],
      { keywordWeight: 0.9, semanticWeight: 0.1 },
    );
    expect(keywordHeavy[0].chunk_id).toBe("a");
    const semanticHeavy = fuseRrf(
      [{ chunk_id: "a", rank: 1 }],
      [{ chunk_id: "b", rank: 1 }],
      { keywordWeight: 0.1, semanticWeight: 0.9 },
    );
    expect(semanticHeavy[0].chunk_id).toBe("b");
  });

  it("scores a result present in one list only from that list", () => {
    const fused = fuseRrf([{ chunk_id: "a", rank: 3 }], [], { keywordWeight: 1, semanticWeight: 1 });
    expect(fused).toHaveLength(1);
    expect(fused[0].keyword_rank).toBe(3);
    expect(fused[0].semantic_rank).toBeNull();
    expect(fused[0].rrf_score).toBeCloseTo(1 / 63, 6);
  });

  it("returns an empty list for two empty inputs", () => {
    expect(fuseRrf([], [])).toEqual([]);
  });
});

describe("routeQuery", () => {
  it("routes questions to hybrid with 20% keyword / 80% semantic", () => {
    for (const q of [
      "How do I reset my password?",
      "What is BM25?",
      "why does the queue retry",
    ]) {
      const routed = routeQuery(q);
      expect(routed.strategy).toBe("hybrid");
      expect(routed.query_type).toBe("question");
      expect(routed.keyword_weight).toBe(0.2);
      expect(routed.semantic_weight).toBe(0.8);
    }
  });

  it("routes short keyword queries to keyword only", () => {
    for (const q of ["bm25", "refund payment", "reset password guide"]) {
      const routed = routeQuery(q);
      expect(routed.strategy).toBe("keyword");
      expect(routed.query_type).toBe("keywords");
      expect(routed.keyword_weight).toBe(1);
      expect(routed.semantic_weight).toBe(0);
    }
  });

  it("routes longer declarative queries to even hybrid", () => {
    const routed = routeQuery("how durable objects store state across requests");
    // Starts with "how", so this is a question, not the declarative case.
    expect(routed.strategy).toBe("hybrid");
    const declarative = routeQuery("durable objects store state across requests reliably");
    expect(declarative.strategy).toBe("hybrid");
    expect(declarative.query_type).toBe("keywords");
    expect(declarative.keyword_weight).toBe(0.5);
    expect(declarative.semantic_weight).toBe(0.5);
  });
});

describe("neuron cost estimates", () => {
  it("uses the published per-token rates (checked 2026-11-30)", () => {
    expect(NEURONS_PER_MILLION_TOKENS_EMBED).toBe(1841);
    expect(NEURONS_PER_MILLION_TOKENS_RERANK).toBe(283);
  });

  it("estimates tokens as ceil(chars / 4), at least 1", () => {
    expect(estimateTokensForChars(0)).toBe(1);
    expect(estimateTokensForChars(4)).toBe(1);
    expect(estimateTokensForChars(5)).toBe(2);
    expect(estimateTokensForChars(2000)).toBe(500);
  });

  it("estimates embedding neurons from the published rate, rounded up", () => {
    // 1M characters is about 250,000 tokens: 250,000 * 1841 / 1M = 460.25.
    expect(estimateEmbedNeurons(["x".repeat(1_000_000)])).toBe(461);
    // A short query costs at least 1 neuron per call, never 0.
    expect(estimateEmbedNeurons(["bm25"])).toBe(1);
    // One 2,000-char chunk is about 500 tokens: 500 * 1841 / 1M = 0.92.
    expect(estimateEmbedNeurons(["x".repeat(2000)])).toBe(1);
  });

  it("estimates rerank neurons from the published rate", () => {
    // Query plus twenty 2,000-char contexts is about 10,003 tokens:
    // 10,003 * 283 / 1M = 2.83, rounded up to 3.
    const contexts = Array.from({ length: 20 }, () => "x".repeat(2000));
    expect(estimateRerankNeurons("bm25 ranking", contexts)).toBe(3);
  });
});

describe("vectorMetadata", () => {
  it("carries workspace_id, chunk_id, document_id, and collection_id", () => {
    const meta = vectorMetadata("ws-1", {
      id: "chunk-1",
      document_id: "doc-1",
      collection_id: "col-1",
      text: "hello",
    });
    expect(meta).toEqual({
      workspace_id: "ws-1",
      chunk_id: "chunk-1",
      document_id: "doc-1",
      collection_id: "col-1",
    });
  });
});
