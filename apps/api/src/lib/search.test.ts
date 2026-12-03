// Search unit tests: FTS query building, snippet plain-text safety, and
// the workspace filter in the SQL. Real isolation against a live D1 is in
// src/search-isolation.test.ts.

import { describe, expect, it } from "vitest";
import {
  CHUNK_DETAILS_SQL,
  SEARCH_COUNT_SQL,
  SEARCH_RESULTS_SQL,
  buildFtsQuery,
  buildSnippet,
} from "./search";

describe("buildFtsQuery", () => {
  it("quotes terms and joins with OR", () => {
    expect(buildFtsQuery("bm25 ranking")).toBe('"bm25" OR "ranking"');
  });

  it("strips FTS5 syntax characters from the input", () => {
    const q = buildFtsQuery('hello "world" OR (test)');
    expect(q).not.toContain("(");
    expect(q).toContain('"hello"');
    expect(q).toContain('"world"');
    expect(q).toContain('"test"');
  });

  it("returns null when there are no searchable terms", () => {
    expect(buildFtsQuery("   ")).toBeNull();
    expect(buildFtsQuery("!!!")).toBeNull();
  });

  it("dedupes repeated terms", () => {
    expect(buildFtsQuery("search search search")).toBe('"search"');
  });
});

describe("buildSnippet", () => {
  it("returns plain text with no HTML passthrough", () => {
    const text =
      '<p>BM25 <b>ranking</b> is great</p><script>alert("xss")</script> and more text here';
    const snippet = buildSnippet(text, "ranking");
    expect(snippet).not.toContain("<p>");
    expect(snippet).not.toContain("<b>");
    expect(snippet).not.toContain("<script>");
    expect(snippet).not.toContain("<");
    expect(snippet).toContain("ranking");
  });

  it("centres the snippet on the first matching term", () => {
    const text = `${"filler ".repeat(40)} needle ${"filler ".repeat(40)}`;
    const snippet = buildSnippet(text, "needle");
    expect(snippet).toContain("needle");
    expect(snippet.length).toBeLessThanOrEqual(290);
    expect(snippet.startsWith("...")).toBe(true);
  });

  it("returns the whole short text unchanged", () => {
    expect(buildSnippet("short text about bm25", "bm25")).toBe("short text about bm25");
  });

  it("returns empty for empty text", () => {
    expect(buildSnippet("", "bm25")).toBe("");
  });
});

describe("workspace isolation in the search SQL", () => {
  it("filters workspace_id in both the results and the count query", () => {
    for (const sql of [SEARCH_RESULTS_SQL, SEARCH_COUNT_SQL]) {
      expect(sql).toContain("c.workspace_id = ?");
      expect(sql).toContain("MATCH ?");
    }
    expect(SEARCH_RESULTS_SQL).toContain("ORDER BY bm25(chunks_fts)");
  });

  it("checks the document ACL in the database query itself", () => {
    for (const sql of [SEARCH_RESULTS_SQL, SEARCH_COUNT_SQL, CHUNK_DETAILS_SQL]) {
      expect(sql).toContain("document_acls");
      expect(sql).toContain("a.principal IN (?, 'workspace')");
    }
  });
});
