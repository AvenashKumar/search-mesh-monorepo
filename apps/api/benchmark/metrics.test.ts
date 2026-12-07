// Unit tests for benchmark/metrics.ts.
// Expected values below are hand-computed, not taken from the code under
// test. DCG uses gain 2^rel - 1 and discount 1 / log2(rank + 1), rank
// 1-based, so rank 1 discounts by 1 / log2(2) = 1, rank 2 by
// 1 / log2(3) = 0.63093, and rank 3 by 1 / log2(4) = 0.5.

import { describe, expect, it } from "vitest";
import { mean, mrrAtK, ndcgAtK, percentile, recallAtK, summarize } from "./metrics";

describe("ndcgAtK", () => {
  it("gives 1 for a perfect ranking", () => {
    // DCG = 3/1 + 1/1.58496 = 3.63093, IDCG is the same, ratio 1.
    const relevant = new Map([
      ["a", 2],
      ["b", 1],
    ]);
    expect(ndcgAtK(["a", "b"], relevant, 2)).toBeCloseTo(1, 10);
  });

  it("gives 1 when the only relevant doc is ranked first, truncated to k=1", () => {
    const relevant = new Map([
      ["a", 2],
      ["b", 1],
    ]);
    expect(ndcgAtK(["a", "b"], relevant, 1)).toBeCloseTo(1, 10);
  });

  it("gives 0 when no relevant doc is in the top k", () => {
    const relevant = new Map([
      ["a", 2],
      ["b", 1],
    ]);
    expect(ndcgAtK(["x", "y"], relevant, 2)).toBe(0);
  });

  it("gives 0 when there are no relevant docs", () => {
    expect(ndcgAtK(["a", "b"], new Map(), 2)).toBe(0);
  });

  it("scores graded relevance: rel-2 below rel-1 is worse than the reverse", () => {
    const relevant = new Map([
      ["a", 2],
      ["b", 1],
    ]);
    const bestFirst = ndcgAtK(["a", "b"], relevant, 2);
    // Swapped: DCG = 1/1 + 3/1.58496 = 1 + 1.89279 = 2.89279.
    // IDCG = 3/1 + 1/1.58496 = 3.63093. Ratio = 2.89279 / 3.63093 = 0.79671.
    const worstFirst = ndcgAtK(["b", "a"], relevant, 2);
    expect(bestFirst).toBeCloseTo(1, 10);
    expect(worstFirst).toBeCloseTo(0.7967, 4);
    expect(worstFirst).toBeLessThan(bestFirst);
  });

  it("discounts a relevant doc at rank 3", () => {
    // Only doc a is relevant, rel 2. DCG = 3 / log2(4) = 3 / 2 = 1.5.
    // IDCG = 3 / log2(2) = 3. Ratio = 1.5 / 3 = 0.5.
    const relevant = new Map([["a", 2]]);
    expect(ndcgAtK(["x", "y", "a"], relevant, 10)).toBeCloseTo(0.5, 10);
  });

  it("ignores relevant docs ranked below k in the ideal order too", () => {
    // k=1, ideal is just the rel-2 doc, so ranking it first is perfect.
    const relevant = new Map([
      ["a", 2],
      ["b", 1],
    ]);
    expect(ndcgAtK(["a", "b"], relevant, 1)).toBeCloseTo(1, 10);
    // Ranking the rel-1 doc first at k=1: DCG = 1, IDCG = 3, ratio 1/3.
    expect(ndcgAtK(["b", "a"], relevant, 1)).toBeCloseTo(1 / 3, 10);
  });
});

describe("recallAtK", () => {
  it("gives 0.5 when 2 of 4 relevant docs are in the top 10", () => {
    const relevant = new Set(["a", "b", "c", "d"]);
    expect(recallAtK(["a", "b", "x", "y"], relevant, 10)).toBe(0.5);
  });

  it("gives 1 when every relevant doc is in the top k", () => {
    const relevant = new Set(["a", "b"]);
    expect(recallAtK(["a", "b", "x"], relevant, 10)).toBe(1);
  });

  it("gives 0 when no relevant doc is in the top k", () => {
    const relevant = new Set(["a", "b"]);
    expect(recallAtK(["x", "y"], relevant, 10)).toBe(0);
  });

  it("only counts docs inside the top k", () => {
    // a is at rank 1, b is at rank 3, so at k=2 only a counts: 1 of 2.
    const relevant = new Set(["a", "b"]);
    expect(recallAtK(["a", "x", "b"], relevant, 2)).toBe(0.5);
    expect(recallAtK(["a", "x", "b"], relevant, 3)).toBe(1);
  });

  it("gives 0 when there are no relevant docs", () => {
    expect(recallAtK(["a", "b"], new Set(), 10)).toBe(0);
  });
});

describe("mrrAtK", () => {
  it("gives 0.5 for a relevant doc at rank 2", () => {
    const relevant = new Set(["a"]);
    expect(mrrAtK(["x", "a"], relevant, 10)).toBe(0.5);
  });

  it("gives 1 for a relevant doc at rank 1", () => {
    const relevant = new Set(["a"]);
    expect(mrrAtK(["a", "x"], relevant, 10)).toBe(1);
  });

  it("gives 0 when no relevant doc is in the top k", () => {
    const relevant = new Set(["a"]);
    expect(mrrAtK(["x", "y"], relevant, 10)).toBe(0);
  });

  it("gives 0 when the first relevant doc is below k", () => {
    const relevant = new Set(["a"]);
    expect(mrrAtK(["x", "y", "a"], relevant, 2)).toBe(0);
    expect(mrrAtK(["x", "y", "a"], relevant, 3)).toBeCloseTo(1 / 3, 10);
  });

  it("uses the first relevant doc, not a later one", () => {
    const relevant = new Set(["a", "b"]);
    expect(mrrAtK(["x", "a", "b"], relevant, 10)).toBe(0.5);
  });

  it("gives 0 when there are no relevant docs", () => {
    expect(mrrAtK(["a", "b"], new Set(), 10)).toBe(0);
  });
});

describe("mean", () => {
  it("averages a list", () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
  });

  it("gives 0 for empty input", () => {
    expect(mean([])).toBe(0);
  });
});

describe("percentile", () => {
  const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);

  it("p95 of 1..100 is 95 by nearest-rank", () => {
    // Rank = ceil(0.95 * 100) = 95, value at rank 95 is 95.
    expect(percentile(oneToHundred, 95)).toBe(95);
  });

  it("p50 of 1..100 is 50, p100 is 100, p0 is 1", () => {
    expect(percentile(oneToHundred, 50)).toBe(50);
    expect(percentile(oneToHundred, 100)).toBe(100);
    expect(percentile(oneToHundred, 0)).toBe(1);
  });

  it("sorts unsorted input before ranking", () => {
    // Sorted: [10, 20, 30, 40]. p50 rank = ceil(0.5 * 4) = 2, value 20.
    // p95 rank = ceil(0.95 * 4) = 4, value 40.
    expect(percentile([40, 10, 30, 20], 50)).toBe(20);
    expect(percentile([40, 10, 30, 20], 95)).toBe(40);
  });

  it("gives 0 for empty input", () => {
    expect(percentile([], 95)).toBe(0);
  });
});

describe("summarize", () => {
  it("summarizes a list of values", () => {
    // Mean = (10 + 20 + 30 + 40) / 4 = 25. p50 rank 2 is 20,
    // p95 rank ceil(0.95 * 4) = 4 is 40, max is 40.
    expect(summarize([10, 20, 30, 40])).toEqual({
      count: 4,
      mean: 25,
      p50: 20,
      p95: 40,
      max: 40,
    });
  });

  it("gives zeros for empty input", () => {
    expect(summarize([])).toEqual({ count: 0, mean: 0, p50: 0, p95: 0, max: 0 });
  });
});
