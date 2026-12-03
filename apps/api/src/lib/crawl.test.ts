// Crawler pure-function tests: URL handling, robots.txt, sitemaps, chunking.
// These need no D1 and no HTMLRewriter, so they run in plain vitest.

import { describe, expect, it } from "vitest";
import {
  CRAWL_MAX_CHUNK_CHARS,
  chunkText,
  isAllowedByRobots,
  isSameOrigin,
  normalizeUrl,
  parseRobotsTxt,
  parseSitemapXml,
  resolveLink,
  sitemapUrlsFromRobots,
} from "./crawl";

describe("normalizeUrl", () => {
  it("lowercases the host and drops the fragment", () => {
    expect(normalizeUrl("https://Example.COM/Path#section")).toBe("https://example.com/Path");
  });
  it("drops a trailing slash on the path", () => {
    expect(normalizeUrl("https://example.com/docs/")).toBe("https://example.com/docs");
  });
  it("keeps the root slash and the query string", () => {
    expect(normalizeUrl("https://example.com/?a=1")).toBe("https://example.com/?a=1");
  });
  it("rejects non-http(s) URLs and garbage", () => {
    expect(normalizeUrl("ftp://example.com/file")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
    expect(normalizeUrl("")).toBeNull();
  });
});

describe("isSameOrigin", () => {
  it("matches scheme, host, and port", () => {
    expect(isSameOrigin("https://example.com/a", "https://example.com/b")).toBe(true);
    expect(isSameOrigin("https://example.com:8443/a", "https://example.com/b")).toBe(false);
    expect(isSameOrigin("http://example.com/a", "https://example.com/b")).toBe(false);
    expect(isSameOrigin("https://other.com/a", "https://example.com/b")).toBe(false);
  });
});

describe("resolveLink", () => {
  it("resolves relative links against the page URL", () => {
    expect(resolveLink("/docs/guide", "https://example.com/start")).toBe("https://example.com/docs/guide");
    expect(resolveLink("guide", "https://example.com/docs/start")).toBe("https://example.com/docs/guide");
    expect(resolveLink("https://example.com/x", "https://example.com/start")).toBe("https://example.com/x");
  });
  it("drops fragments, mailto, tel, and javascript links", () => {
    expect(resolveLink("#top", "https://example.com/start")).toBeNull();
    expect(resolveLink("mailto:a@example.com", "https://example.com/start")).toBeNull();
    expect(resolveLink("tel:+1", "https://example.com/start")).toBeNull();
    expect(resolveLink("javascript:void(0)", "https://example.com/start")).toBeNull();
  });
});

describe("parseRobotsTxt and isAllowedByRobots", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /private/",
    "Disallow: /tmp",
    "Allow: /tmp/public",
    "",
    "User-agent: SearchMesh",
    "Disallow: /nobot",
    "",
    "Sitemap: https://example.com/sitemap.xml",
  ].join("\n");
  const groups = parseRobotsTxt(robots);

  it("parses groups, rules, and sitemaps", () => {
    expect(groups.length).toBe(2);
    expect(groups[0].userAgents).toEqual(["*"]);
    expect(groups[0].disallow).toEqual(["/private/", "/tmp"]);
    expect(groups[0].allow).toEqual(["/tmp/public"]);
    expect(groups[1].userAgents).toEqual(["searchmesh"]);
    expect(groups[1].disallow).toEqual(["/nobot"]);
    expect(sitemapUrlsFromRobots(groups)).toEqual(["https://example.com/sitemap.xml"]);
  });

  it("prefers the SearchMesh group over the wildcard group", () => {
    expect(isAllowedByRobots("https://example.com/nobot", groups)).toBe(false);
    // /private/ is only in the wildcard group, so the SearchMesh group
    // (which does not disallow it) allows it.
    expect(isAllowedByRobots("https://example.com/private/page", groups)).toBe(true);
  });

  it("applies the wildcard group when no agent group matches", () => {
    const onlyWildcard = parseRobotsTxt("User-agent: *\nDisallow: /private/\n");
    expect(isAllowedByRobots("https://example.com/private/x", onlyWildcard)).toBe(false);
    expect(isAllowedByRobots("https://example.com/public", onlyWildcard)).toBe(true);
  });

  it("lets the longest matching rule win, with Allow beating Disallow on a tie", () => {
    const rules = parseRobotsTxt("User-agent: *\nDisallow: /tmp\nAllow: /tmp/public\n");
    expect(isAllowedByRobots("https://example.com/tmp/public", rules)).toBe(true);
    expect(isAllowedByRobots("https://example.com/tmp/other", rules)).toBe(false);
  });

  it("allows everything when there is no robots.txt", () => {
    expect(isAllowedByRobots("https://example.com/anything", [])).toBe(true);
    expect(isAllowedByRobots("https://example.com/anything", parseRobotsTxt(""))).toBe(true);
  });
});

describe("parseSitemapXml", () => {
  it("reads page URLs from a urlset", () => {
    const xml = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://example.com/a</loc></url>
      <url><loc>https://example.com/b</loc><lastmod>2026-01-01</lastmod></url>
    </urlset>`;
    expect(parseSitemapXml(xml)).toEqual({
      pages: ["https://example.com/a", "https://example.com/b"],
      sitemaps: [],
    });
  });

  it("reads nested sitemap URLs from a sitemapindex", () => {
    const xml = `<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap>
      <sitemap><loc>https://example.com/s2.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemapXml(xml)).toEqual({
      pages: [],
      sitemaps: ["https://example.com/s1.xml", "https://example.com/s2.xml"],
    });
  });

  it("returns empty lists for garbage", () => {
    expect(parseSitemapXml("not xml at all")).toEqual({ pages: [], sitemaps: [] });
  });
});

describe("chunkText", () => {
  it("keeps short text in one chunk", () => {
    const chunks = chunkText("Hello world, this is a short page.");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("Hello world, this is a short page.");
    expect(chunks[0].ord).toBe(0);
  });

  it("splits on paragraph breaks and numbers chunks in order", () => {
    const text = ["First paragraph here.", "Second paragraph here.", "Third paragraph here."].join("\n\n");
    const chunks = chunkText(text);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.ord)).toEqual([0, 1, 2]);
  });

  it("never exceeds the max chunk size", () => {
    const long = "word ".repeat(3000);
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(CRAWL_MAX_CHUNK_CHARS);
    }
  });

  it("returns no chunks for empty text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   ")).toEqual([]);
  });
});
