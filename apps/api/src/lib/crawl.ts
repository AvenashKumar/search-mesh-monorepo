// Website crawler, phase 4.
// A crawl starts at one seed URL and follows links on the same site,
// through the searchmesh-crawl queue, so it never blocks searches.
// It respects robots.txt and sitemaps, caps depth and page count, and
// skips pages whose content has not changed (content hash).
//
// Budget guards: every crawl is capped (max depth, max pages) and every
// D1 write is counted against the workspace d1_writes budget. Queue
// messages expire after 24h on the Free plan, so the frontier table in
// D1 is the source of truth and a daily Cron refills the queue from it.
// Fetch uses the Worker's own fetch with a timeout and a size cap; the
// Worker's 10 ms CPU limit rules out server-side parsing of large pages,
// so text is extracted with HTMLRewriter, which streams, and pages over
// the size cap are skipped.

import type { Env } from "../env";
import { ApiError } from "./errors";
import { newId, nowMs, runBatched, sha256Hex } from "./db";
import { requireBudget, recordUsage } from "./budget";
import { logAudit } from "./audit";
import {
  contentHashForDocument,
  insertDocumentWithChunks,
  type IngestChunkInput,
} from "./ingest";
import { embedChunksBestEffort } from "./embeddings";

export const CRAWL_DEFAULT_MAX_DEPTH = 3;
export const CRAWL_MAX_DEPTH = 5;
export const CRAWL_DEFAULT_MAX_PAGES = 100;
export const CRAWL_MAX_PAGES = 1000;
export const CRAWL_FETCH_TIMEOUT_MS = 10_000;
export const CRAWL_MAX_PAGE_BYTES = 5_242_880; // 5 MB
export const CRAWL_MAX_CHUNK_CHARS = 2_000;
export const CRAWL_QUEUE_REFILL_LIMIT = 100;
export const CRAWL_USER_AGENT = "SearchMesh/1.0 (+https://search.avenash-kumar.com)";
export const CRAWL_MAX_REDIRECTS = 5;
// One page (or one sitemap) may only contribute so many new frontier rows.
// Without a cap a single page with a huge link list could spend the whole
// daily D1 write budget on rows the crawl will never fetch, because
// max_pages only counts pages actually crawled.
export const CRAWL_MAX_LINKS_PER_PAGE = 200;
export const CRAWL_MAX_NESTED_SITEMAPS = 10;

export interface CrawlSiteRow {
  id: string;
  workspace_id: string;
  collection_id: string;
  seed_url: string;
  max_depth: number;
  max_pages: number;
  respect_robots: number;
  use_browser_rendering: number;
  status: string;
  pages_crawled: number;
  pages_queued: number;
  pages_skipped: number;
  pages_failed: number;
  robots_txt: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface CrawlFrontierRow {
  workspace_id: string;
  url: string;
  site_id: string;
  collection_id: string;
  status: string;
  depth: number;
  content_hash: string | null;
  last_crawled_at: number | null;
  created_at: number;
}

export interface CrawlQueueMessage {
  siteId: string;
  workspaceId: string;
  collectionId: string;
  url: string;
  depth: number;
}

// ---------------------------------------------------------------------------
// Which addresses the crawler may fetch
//
// The crawler fetches addresses that signed-in users choose, from inside
// the Worker, so it needs the usual server-side request forgery (SSRF)
// guards. Only public http(s) addresses on the default port qualify:
// no credentials in the URL (they would also end up stored and shown back
// to workspace members), no localhost or intranet-style names, no private,
// loopback, link-local, or reserved IP literals, and not SearchMesh
// itself. The URL parser normalizes odd IPv4 spellings (hex, octal, one
// big integer) to dotted form before this check runs, so those spellings
// cannot slip past it.
//
// One limit is worth naming plainly: a Worker cannot resolve a hostname
// itself and then pin the connection to the address it checked, so a
// public name that resolves to a private address is left to the platform,
// which does not route Worker fetches to private networks. This check
// covers everything the Worker can see.
// ---------------------------------------------------------------------------

function ipv4IsPublic(parts: number[]): boolean {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast and reserved
  return true;
}

function expandIpv6(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (text: string): number[] | null => {
    if (text === "") return [];
    const groups: number[] = [];
    for (const part of text.split(":")) {
      if (part.includes(".")) {
        const v4 = part.split(".").map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  };
  const head = parse(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parse(halves[1]);
  if (!tail || head.length + tail.length > 8) return null;
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}

function ipv6IsPublic(address: string): boolean {
  const g = expandIpv6(address.toLowerCase());
  if (!g) return false;
  if (g.every((n) => n === 0)) return false; // unspecified
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return false; // loopback
  // IPv4-mapped and IPv4-translated forms get the IPv4 rules.
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return ipv4IsPublic([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return false; // unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // discard
  return (g[0] & 0xe000) === 0x2000; // global unicast only
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost", ".local", ".internal", ".intranet", ".home", ".corp", ".lan",
];

/** True when the crawler may fetch this URL at all. See the block above. */
export function isPublicCrawlUrl(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  // Default port only. The parser drops a default port, so anything left
  // here is a non-standard port, which a public website does not need.
  if (url.port !== "") return false;
  let host = url.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "search.avenash-kumar.com") return false;
  if (host.startsWith("[")) return ipv6IsPublic(host.slice(1, -1));
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    return parts.every((n) => n <= 255) && ipv4IsPublic(parts);
  }
  if (host === "localhost" || !host.includes(".")) return false;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  return true;
}

/** Normalize a URL for dedupe: lowercase host, drop the fragment, drop a trailing slash on the path. Returns null for anything the crawler may not fetch, so seeds, page links, and sitemap entries all pass the same check. */
export function normalizeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!isPublicCrawlUrl(url)) return null;
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
  }
  return url.toString();
}

/** True when the URL is on the same origin (scheme + host + port) as the seed. */
export function isSameOrigin(raw: string, seedRaw: string): boolean {
  try {
    const url = new URL(raw);
    const seed = new URL(seedRaw);
    return url.origin === seed.origin;
  } catch {
    return false;
  }
}

/** Resolve a possibly relative link against a page URL, then normalize it. */
export function resolveLink(href: string, baseUrl: string): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("javascript:")
  ) {
    return null;
  }
  try {
    return normalizeUrl(new URL(trimmed, baseUrl).toString());
  } catch {
    return null;
  }
}

export interface RobotsRule {
  userAgents: string[];
  disallow: string[];
  allow: string[];
  sitemaps: string[];
}

/**
 * Parse a robots.txt file. Rules are grouped by user-agent; a group
 * applies when it names "*" or "searchmesh". The most specific group
 * wins (a group naming our agent beats "*"). Sitemap lines are kept
 * separately, they are not access rules.
 */
export function parseRobotsTxt(text: string): RobotsRule[] {
  const groups: RobotsRule[] = [];
  let current: RobotsRule | null = null;
  const sitemaps: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split("#")[0].trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      const agent = value.toLowerCase();
      if (current && current.userAgents.length > 0 && current.disallow.length === 0 && current.allow.length === 0) {
        current.userAgents.push(agent);
      } else {
        current = { userAgents: [agent], disallow: [], allow: [] , sitemaps: [] };
        groups.push(current);
      }
    } else if (key === "disallow" && current) {
      if (value) current.disallow.push(value);
    } else if (key === "allow" && current) {
      if (value) current.allow.push(value);
    } else if (key === "sitemap") {
      sitemaps.push(value);
    }
  }
  // Sitemaps belong to the whole file, not one group.
  for (const group of groups) group.sitemaps = sitemaps;
  return groups;
}

/** True when the URL may be fetched under these robots rules. */
export function isAllowedByRobots(url: string, groups: RobotsRule[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const path = parsed.pathname + parsed.search;
  // Prefer a group naming our agent, else the "*" group. No group means allowed.
  const specific = groups.find((g) => g.userAgents.includes("searchmesh"));
  const wildcard = groups.find((g) => g.userAgents.includes("*"));
  const group = specific ?? wildcard;
  if (!group) return true;
  // The longest matching rule wins; Allow beats Disallow on a tie.
  let bestAllow = -1;
  let bestDisallow = -1;
  for (const rule of group.allow) {
    if (rule && path.startsWith(rule)) bestAllow = Math.max(bestAllow, rule.length);
  }
  for (const rule of group.disallow) {
    if (rule && path.startsWith(rule)) bestDisallow = Math.max(bestDisallow, rule.length);
  }
  if (bestDisallow < 0) return true;
  if (bestAllow < 0) return false;
  return bestAllow >= bestDisallow;
}

/** Collect the sitemap URLs listed in robots rules (usually one). */
export function sitemapUrlsFromRobots(groups: RobotsRule[]): string[] {
  const seen = new Set<string>();
  for (const group of groups) {
    for (const url of group.sitemaps) {
      const normalized = normalizeUrl(url);
      if (normalized) seen.add(normalized);
    }
  }
  return [...seen];
}

/**
 * Parse a sitemap XML document. Handles a urlset (page URLs) and a
 * sitemapindex (nested sitemap URLs). Returns page URLs and nested
 * sitemap URLs separately.
 */
export function parseSitemapXml(text: string): { pages: string[]; sitemaps: string[] } {
  const pages: string[] = [];
  const sitemaps: string[] = [];
  const isIndex = text.includes("<sitemapindex");
  const locRe = /<loc>\s*([^<]+?)\s*<\/loc>/g;
  let match: RegExpExecArray | null;
  while ((match = locRe.exec(text)) !== null) {
    const normalized = normalizeUrl(match[1].trim());
    if (!normalized) continue;
    if (isIndex) sitemaps.push(normalized);
    else pages.push(normalized);
  }
  return { pages, sitemaps };
}

/**
 * Extract the visible text and the links from an HTML page.
 * HTMLRewriter streams the page, so a large page never sits whole in
 * memory. Script, style, noscript, and head content are skipped. Link
 * targets are resolved against the page URL and normalized; only
 * same-origin http(s) links are kept.
 */
/**
 * Decode the common HTML entities. Used by the regex fallback only;
 * HTMLRewriter decodes entities itself.
 */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/**
 * Regex fallback for text and link extraction, used only when
 * HTMLRewriter is unavailable (plain node, i.e. unit tests). The Worker
 * runtime always has HTMLRewriter, so production never takes this path.
 * It strips script, style, and head blocks, then all tags, and collects
 * hrefs from anchor tags.
 */
function extractWithRegex(
  html: string,
  pageUrl: string,
): { text: string; title: string; links: string[] } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim())
    : "";
  const links: string[] = [];
  const linkRe = /<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const resolved = resolveLink(m[1], pageUrl);
    if (resolved && isSameOrigin(resolved, pageUrl)) links.push(resolved);
  }
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<head[\s\S]*?<\/head>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  return { text, title, links: [...new Set(links)] };
}

export async function extractTextAndLinks(
  html: string,
  pageUrl: string,
): Promise<{ text: string; title: string; links: string[] }> {
  if (typeof HTMLRewriter === "undefined") {
    return extractWithRegex(html, pageUrl);
  }
  const chunks: string[] = [];
  const links: string[] = [];
  const titleParts: string[] = [];
  let skipDepth = 0;
  let inTitle = false;
  const rewriter = new HTMLRewriter()
    .on("script, style, noscript, head", {
      element(el) {
        skipDepth += 1;
        el.onEndTag(() => {
          skipDepth -= 1;
        });
      },
    })
    .on("title", {
      element(el) {
        inTitle = true;
        el.onEndTag(() => {
          inTitle = false;
        });
      },
      text(text) {
        if (inTitle) titleParts.push(text.text);
      },
    })
    .on("a[href]", {
      element(el) {
        const href = el.getAttribute("href");
        if (href) {
          const resolved = resolveLink(href, pageUrl);
          if (resolved && isSameOrigin(resolved, pageUrl)) links.push(resolved);
        }
      },
    })
    .on("*", {
      text(text) {
        if (skipDepth > 0) return;
        const piece = text.text;
        if (piece.trim().length > 0) chunks.push(piece);
      },
    });
  // HTMLRewriter has no direct "transform a string" API; feed the whole
  // document through a Response so it streams through the rewriter.
  const res = new Response(html, { headers: { "content-type": "text/html" } });
  await rewriter.transform(res).text();
  const text = chunks.join(" ").replace(/\s+/g, " ").trim();
  const title = titleParts.join(" ").replace(/\s+/g, " ").trim();
  return { text, title, links: [...new Set(links)] };
}

/**
 * Split page text into chunks of at most maxChars characters, cutting on
 * paragraph breaks first, then sentences, then hard at the limit, so a
 * chunk never cuts a word in half when a clean break exists nearby.
 */
export function chunkText(text: string, maxChars = CRAWL_MAX_CHUNK_CHARS): IngestChunkInput[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0);
  const pieces: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      pieces.push(para);
      continue;
    }
    // Long paragraph: split on sentence ends, then hard-split.
    const sentences = para.split(/(?<=[.!?])\s+/);
    let current = "";
    for (const sentence of sentences) {
      if ((current + " " + sentence).trim().length <= maxChars) {
        current = (current + " " + sentence).trim();
      } else {
        if (current) pieces.push(current);
        if (sentence.length <= maxChars) {
          current = sentence;
        } else {
          for (let i = 0; i < sentence.length; i += maxChars) {
            pieces.push(sentence.slice(i, i + maxChars));
          }
          current = "";
        }
      }
    }
    if (current) pieces.push(current);
  }
  return pieces.map((text, ord) => ({ text, ord }));
}

/** True when a redirect stays on the same site: same host, or the www
 * variant of it, with an http to https upgrade allowed. A redirect to a
 * different site would take the crawl outside the site the user asked for,
 * past that site's robots.txt, so it is not followed. */
export function isSameSiteRedirect(from: URL, to: URL): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return bare(from.hostname) === bare(to.hostname);
}

async function readBodyWithCap(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

/** Fetch with a timeout and a size cap. Returns null on timeout or oversize.
 * Redirects are followed by hand, at most CRAWL_MAX_REDIRECTS of them, and
 * every hop has to pass the same public-address check as the seed and stay
 * on the same site, so a redirect cannot walk the crawler somewhere the
 * seed check would have refused. The body is read as a stream and cut off
 * at the cap, because a server can simply leave content-length out. */
export async function fetchWithLimits(
  url: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = CRAWL_FETCH_TIMEOUT_MS,
  maxBytes = CRAWL_MAX_PAGE_BYTES,
): Promise<{ status: number; contentType: string; body: string; url: string } | null> {
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return null;
  }
  if (!isPublicCrawlUrl(current)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop <= CRAWL_MAX_REDIRECTS; hop++) {
      const res = await fetchFn(current.toString(), {
        signal: controller.signal,
        headers: { "user-agent": CRAWL_USER_AGENT },
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location || hop === CRAWL_MAX_REDIRECTS) return null;
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return null;
        }
        if (!isPublicCrawlUrl(next) || !isSameSiteRedirect(current, next)) return null;
        current = next;
        continue;
      }
      const contentType = res.headers.get("content-type") ?? "";
      const contentLength = res.headers.get("content-length");
      if (contentLength && Number(contentLength) > maxBytes) return null;
      const body = await readBodyWithCap(res, maxBytes);
      if (body === null) return null;
      return { status: res.status, contentType, body, url: current.toString() };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getCrawlSite(
  db: D1Database,
  workspaceId: string,
  siteId: string,
): Promise<CrawlSiteRow | null> {
  return db
    .prepare(
      "SELECT id, workspace_id, collection_id, seed_url, max_depth, max_pages, respect_robots, use_browser_rendering, status, pages_crawled, pages_queued, pages_skipped, pages_failed, robots_txt, error, created_at, updated_at FROM crawl_sites WHERE id = ? AND workspace_id = ?",
    )
    .bind(siteId, workspaceId)
    .first<CrawlSiteRow>();
}

async function updateSiteCounters(
  db: D1Database,
  site: CrawlSiteRow,
  delta: { crawled?: number; queued?: number; skipped?: number; failed?: number },
): Promise<void> {
  await db
    .prepare(
      `UPDATE crawl_sites SET pages_crawled = pages_crawled + ?, pages_queued = pages_queued + ?,
       pages_skipped = pages_skipped + ?, pages_failed = pages_failed + ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`,
    )
    .bind(
      delta.crawled ?? 0,
      delta.queued ?? 0,
      delta.skipped ?? 0,
      delta.failed ?? 0,
      nowMs(),
      site.id,
      site.workspace_id,
    )
    .run();
}

async function setFrontierStatus(
  db: D1Database,
  workspaceId: string,
  siteId: string,
  url: string,
  status: string,
  contentHash: string | null = null,
): Promise<void> {
  await db
    .prepare(
      "UPDATE crawl_frontier SET status = ?, content_hash = COALESCE(?, content_hash), last_crawled_at = ? WHERE workspace_id = ? AND site_id = ? AND url = ?",
    )
    .bind(status, contentHash, nowMs(), workspaceId, siteId, url)
    .run();
}

/**
 * Enqueue new frontier URLs for a crawl: insert the frontier row (ignore
 * when the URL is already there for this workspace) and send the queue
 * message. Returns how many were newly queued.
 */
export async function enqueueFrontierUrls(
  env: Env,
  site: CrawlSiteRow,
  urls: { url: string; depth: number }[],
): Promise<number> {
  const db = env.DB;
  let queued = 0;
  const statements: D1PreparedStatement[] = [];
  const toSend: { url: string; depth: number }[] = [];
  const seen = new Set<string>();
  // A crawl never needs more frontier rows than it may fetch, plus room
  // for the ones robots.txt or a failed fetch will skip.
  const frontierCap = Math.min(urls.length, site.max_pages * 2);
  for (const { url, depth } of urls.slice(0, frontierCap)) {
    if (seen.has(url)) continue;
    seen.add(url);
    const existing = await db
      .prepare("SELECT 1 AS found FROM crawl_frontier WHERE workspace_id = ? AND site_id = ? AND url = ?")
      .bind(site.workspace_id, site.id, url)
      .first<{ found: number }>();
    if (existing) continue;
    statements.push(
      db
        .prepare(
          "INSERT INTO crawl_frontier (workspace_id, url, site_id, collection_id, status, depth, content_hash, last_crawled_at, created_at) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, ?)",
        )
        .bind(site.workspace_id, url, site.id, site.collection_id, depth, nowMs()),
    );
    toSend.push({ url, depth });
  }
  if (statements.length > 0) {
    await requireBudget(env, site.workspace_id, "d1_writes", statements.length);
    await runBatched(db, statements);
    await recordUsage(env, site.workspace_id, "d1_writes", statements.length);
  }
  for (const { url, depth } of toSend) {
    const message: CrawlQueueMessage = {
      siteId: site.id,
      workspaceId: site.workspace_id,
      collectionId: site.collection_id,
      url,
      depth,
    };
    try {
      await env.CRAWL_QUEUE.send(message);
      queued += 1;
    } catch {
      // Queue unavailable (local dev without the binding): leave the
      // frontier row pending; the daily Cron refill re-queues it.
    }
  }
  if (queued > 0) {
    await updateSiteCounters(db, site, { queued });
  }
  return queued;
}

/**
 * Replace a crawled document's chunks with fresh ones: delete the old
 * chunk rows and their FTS rows, then insert the new chunks. The
 * document row and its ACL stay, so sharing is preserved.
 */
async function replaceDocumentChunks(
  db: D1Database,
  workspaceId: string,
  documentId: string,
  chunks: IngestChunkInput[],
): Promise<{ chunks: { id: string; document_id: string; collection_id: string; text: string }[]; rowsWritten: number }> {
  const oldChunks = await db
    .prepare("SELECT id FROM chunks WHERE workspace_id = ? AND document_id = ?")
    .bind(workspaceId, documentId)
    .all<{ id: string }>();
  const statements: D1PreparedStatement[] = [];
  let rowsWritten = 0;
  for (const row of oldChunks.results ?? []) {
    statements.push(
      db.prepare("DELETE FROM chunks_fts WHERE rowid = (SELECT rowid FROM chunks WHERE id = ?)").bind(row.id),
    );
    statements.push(db.prepare("DELETE FROM chunks WHERE id = ?").bind(row.id));
    rowsWritten += 2;
  }
  const ordered = chunks.slice().sort((a, b) => a.ord - b.ord);
  const inserted: { id: string; document_id: string; collection_id: string; text: string }[] = [];
  // The collection id is read back from the document row by the caller;
  // it is passed through here via the chunks' ord only, so fetch it.
  const doc = await db
    .prepare("SELECT collection_id FROM documents WHERE id = ? AND workspace_id = ?")
    .bind(documentId, workspaceId)
    .first<{ collection_id: string }>();
  const collectionId = doc?.collection_id ?? "";
  const createdAt = nowMs();
  for (const chunk of ordered) {
    const chunkId = newId();
    inserted.push({ id: chunkId, document_id: documentId, collection_id: collectionId, text: chunk.text });
    statements.push(
      db
        .prepare(
          "INSERT INTO chunks (id, workspace_id, document_id, collection_id, ord, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(chunkId, workspaceId, documentId, collectionId, chunk.ord, chunk.text, createdAt),
    );
    statements.push(
      db.prepare("INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id = ?").bind(chunkId),
    );
    rowsWritten += 2;
  }
  await runBatched(db, statements);
  return { chunks: inserted, rowsWritten };
}

/**
 * Crawl one queued page. This is the searchmesh-crawl queue consumer.
 * Returns a short outcome string for logging. Never throws for a single
 * bad page: failures are recorded on the frontier and the site, and the
 * message is acknowledged so it does not retry forever.
 */
export async function processCrawlMessage(
  env: Env,
  message: CrawlQueueMessage,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const db = env.DB;
  const { siteId, workspaceId, collectionId, url, depth } = message;
  const site = await getCrawlSite(db, workspaceId, siteId);
  if (!site) return "site-gone";
  if (site.status !== "running") return "site-not-running";
  const frontier = await db
    .prepare(
      "SELECT workspace_id, url, site_id, collection_id, status, depth, content_hash, last_crawled_at, created_at FROM crawl_frontier WHERE workspace_id = ? AND site_id = ? AND url = ?",
    )
    .bind(workspaceId, siteId, url)
    .first<CrawlFrontierRow>();
  if (!frontier || frontier.status !== "pending") return "already-handled";
  if (depth > site.max_depth) {
    await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
    await updateSiteCounters(db, site, { skipped: 1 });
    return "too-deep";
  }
  if (site.pages_crawled >= site.max_pages) {
    await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
    await updateSiteCounters(db, site, { skipped: 1 });
    return "page-cap";
  }
  await setFrontierStatus(db, workspaceId, siteId, url, "crawling");
  try {
    // robots.txt: fetch once per site and cache it on the site row.
    let robotsGroups: RobotsRule[] = [];
    if (site.respect_robots) {
      let robotsText = site.robots_txt;
      if (robotsText === null) {
        const origin = new URL(site.seed_url).origin;
        const robotsRes = await fetchWithLimits(`${origin}/robots.txt`, fetchFn);
        robotsText = robotsRes && robotsRes.status === 200 ? robotsRes.body : "";
        await db
          .prepare("UPDATE crawl_sites SET robots_txt = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
          .bind(robotsText, nowMs(), site.id, workspaceId)
          .run();
      }
      robotsGroups = parseRobotsTxt(robotsText);
      if (!isAllowedByRobots(url, robotsGroups)) {
        await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
        await updateSiteCounters(db, site, { skipped: 1 });
        return "robots-disallowed";
      }
    }
    // Sitemap: if the seed itself is a sitemap, or robots names one,
    // enqueue its pages instead of fetching it as a document.
    const isSitemapUrl =
      url.endsWith("sitemap.xml") || url.endsWith("sitemap_index.xml");
    const sitemapCandidates = isSitemapUrl
      ? [url]
      : sitemapUrlsFromRobots(robotsGroups).filter((u) => isSameOrigin(u, site.seed_url));
    if (sitemapCandidates.length > 0 && depth === 0) {
      let enqueued = 0;
      for (const sitemapUrl of sitemapCandidates) {
        const res = await fetchWithLimits(sitemapUrl, fetchFn);
        if (!res || res.status !== 200) continue;
        const parsed = parseSitemapXml(res.body);
        const pages = parsed.pages
          .filter((p) => isSameOrigin(p, site.seed_url))
          .slice(0, site.max_pages)
          .map((p) => ({ url: p, depth: 1 }));
        enqueued += await enqueueFrontierUrls(env, site, pages);
        for (const nested of parsed.sitemaps.filter((s) => isSameOrigin(s, site.seed_url)).slice(0, CRAWL_MAX_NESTED_SITEMAPS)) {
          const nestedRes = await fetchWithLimits(nested, fetchFn);
          if (!nestedRes || nestedRes.status !== 200) continue;
          const nestedParsed = parseSitemapXml(nestedRes.body);
          const nestedPages = nestedParsed.pages
            .filter((p) => isSameOrigin(p, site.seed_url))
            .slice(0, site.max_pages)
            .map((p) => ({ url: p, depth: 1 }));
          enqueued += await enqueueFrontierUrls(env, site, nestedPages);
        }
      }
      await setFrontierStatus(db, workspaceId, siteId, url, "done");
      await updateSiteCounters(db, site, { crawled: 1 });
      return `sitemap-${enqueued}-queued`;
    }
    // Fetch the page.
    const fetched = await fetchWithLimits(url, fetchFn);
    if (!fetched || fetched.status >= 400) {
      await setFrontierStatus(db, workspaceId, siteId, url, "failed");
      await updateSiteCounters(db, site, { failed: 1 });
      return fetched ? `http-${fetched.status}` : "fetch-failed";
    }
    if (!fetched.contentType.includes("text/html")) {
      await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
      await updateSiteCounters(db, site, { skipped: 1 });
      return "not-html";
    }
    const { text, title: pageTitle, links } = await extractTextAndLinks(fetched.body, fetched.url);
    if (text.length === 0) {
      await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
      await updateSiteCounters(db, site, { skipped: 1 });
      return "empty-page";
    }
    // Content-hash skip: unchanged pages are not re-indexed.
    const pageHash = await sha256Hex(text);
    if (frontier.content_hash === pageHash) {
      await setFrontierStatus(db, workspaceId, siteId, url, "done", pageHash);
      await updateSiteCounters(db, site, { skipped: 1 });
      return "unchanged";
    }
    const chunks = chunkText(text);
    if (chunks.length === 0) {
      await setFrontierStatus(db, workspaceId, siteId, url, "skipped");
      await updateSiteCounters(db, site, { skipped: 1 });
      return "empty-page";
    }
    // Budget: one documents row plus one ACL row when new, two rows per
    // chunk (chunks + FTS), plus the frontier and site updates.
    await requireBudget(env, workspaceId, "d1_writes", chunks.length * 2 + 4);
    const title = pageTitle || text.slice(0, 120).trim() || url;
    const existing = await db
      .prepare("SELECT id FROM documents WHERE workspace_id = ? AND collection_id = ? AND source = ?")
      .bind(workspaceId, collectionId, url)
      .first<{ id: string }>();
    let newChunks: { id: string; document_id: string; collection_id: string; text: string }[] = [];
    let rowsWritten = 0;
    if (existing) {
      const replaced = await replaceDocumentChunks(db, workspaceId, existing.id, chunks);
      newChunks = replaced.chunks;
      rowsWritten = replaced.rowsWritten;
    } else {
      const doc = { title, source: url, chunks };
      const hash = await contentHashForDocument(doc);
      const inserted = await insertDocumentWithChunks(db, workspaceId, collectionId, doc, hash, null);
      newChunks = inserted.chunks;
      rowsWritten = inserted.newChunks * 2 + 2;
    }
    await recordUsage(env, workspaceId, "d1_writes", rowsWritten);
    await embedChunksBestEffort(env, workspaceId, newChunks);
    await setFrontierStatus(db, workspaceId, siteId, url, "done", pageHash);
    await updateSiteCounters(db, site, { crawled: 1 });
    // Follow same-origin links one level deeper, within the caps.
    if (depth < site.max_depth) {
      const fresh = links
        .slice(0, CRAWL_MAX_LINKS_PER_PAGE)
        .filter((link) => link !== url)
        .map((link) => ({ url: link, depth: depth + 1 }));
      if (fresh.length > 0) {
        await enqueueFrontierUrls(env, site, fresh);
      }
    }
    // Mark the site done when nothing is left pending or crawling.
    const remaining = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM crawl_frontier WHERE site_id = ? AND workspace_id = ? AND status IN ('pending', 'crawling')",
      )
      .bind(site.id, workspaceId)
      .first<{ n: number }>();
    if ((remaining?.n ?? 0) === 0) {
      await db
        .prepare("UPDATE crawl_sites SET status = 'done', updated_at = ? WHERE id = ? AND workspace_id = ?")
        .bind(nowMs(), site.id, workspaceId)
        .run();
    }
    return "crawled";
  } catch (err) {
    const message = err instanceof Error ? err.message : "Crawl failed";
    try {
      await setFrontierStatus(db, workspaceId, siteId, url, "failed");
      await updateSiteCounters(db, site, { failed: 1 });
    } catch {
      // The status update itself failed; nothing else to do.
    }
    console.log(`Crawl of ${url} failed: ${message}`);
    return "error";
  }
}

/**
 * Create a crawl site, seed the frontier with the seed URL, and send the
 * first queue message. Throws ApiError (400 validation, 429 budget) on
 * refusal. The caller must have write access to the workspace.
 */
export async function startCrawl(
  env: Env,
  workspaceId: string,
  collectionId: string,
  body: unknown,
): Promise<CrawlSiteRow> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "validation_error", "Request body must be a JSON object");
  }
  const input = body as Record<string, unknown>;
  const seedRaw = input.seed_url;
  if (typeof seedRaw !== "string" || seedRaw.length === 0) {
    throw new ApiError(400, "validation_error", "seed_url is required");
  }
  const seedUrl = normalizeUrl(seedRaw);
  if (!seedUrl) {
    throw new ApiError(400, "validation_error", "seed_url must be a public http(s) URL on the default port, without credentials");
  }
  const maxDepth =
    typeof input.max_depth === "number" ? Math.floor(input.max_depth) : CRAWL_DEFAULT_MAX_DEPTH;
  if (maxDepth < 0 || maxDepth > CRAWL_MAX_DEPTH) {
    throw new ApiError(400, "validation_error", `max_depth must be between 0 and ${CRAWL_MAX_DEPTH}`);
  }
  const maxPages =
    typeof input.max_pages === "number" ? Math.floor(input.max_pages) : CRAWL_DEFAULT_MAX_PAGES;
  if (maxPages < 1 || maxPages > CRAWL_MAX_PAGES) {
    throw new ApiError(400, "validation_error", `max_pages must be between 1 and ${CRAWL_MAX_PAGES}`);
  }
  const respectRobots = input.respect_robots !== false;
  const useBrowserRendering = input.use_browser_rendering === true;
  if (useBrowserRendering) {
    throw new ApiError(
      400,
      "validation_error",
      "Browser rendering is not wired up yet; crawl with fetch for now",
    );
  }
  await requireBudget(env, workspaceId, "d1_writes", 3);
  const now = nowMs();
  const site: CrawlSiteRow = {
    id: newId(),
    workspace_id: workspaceId,
    collection_id: collectionId,
    seed_url: seedUrl,
    max_depth: maxDepth,
    max_pages: maxPages,
    respect_robots: respectRobots ? 1 : 0,
    use_browser_rendering: 0,
    status: "running",
    pages_crawled: 0,
    pages_queued: 1,
    pages_skipped: 0,
    pages_failed: 0,
    robots_txt: null,
    error: null,
    created_at: now,
    updated_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO crawl_sites (id, workspace_id, collection_id, seed_url, max_depth, max_pages,
     respect_robots, use_browser_rendering, status, pages_crawled, pages_queued, pages_skipped,
     pages_failed, robots_txt, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      site.id, site.workspace_id, site.collection_id, site.seed_url, site.max_depth,
      site.max_pages, site.respect_robots, site.use_browser_rendering, site.status,
      site.pages_crawled, site.pages_queued, site.pages_skipped, site.pages_failed,
      site.robots_txt, site.error, site.created_at, site.updated_at,
    )
    .run();
  await env.DB.prepare(
    "INSERT INTO crawl_frontier (workspace_id, url, site_id, collection_id, status, depth, content_hash, last_crawled_at, created_at) VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, ?)",
  )
    .bind(workspaceId, seedUrl, site.id, collectionId, now)
    .run();
  await recordUsage(env, workspaceId, "d1_writes", 2);
  try {
    await env.CRAWL_QUEUE.send({
      siteId: site.id,
      workspaceId,
      collectionId,
      url: seedUrl,
      depth: 0,
    } satisfies CrawlQueueMessage);
  } catch {
    // Queue unavailable (local dev without the binding): the frontier row
    // stays pending and the daily Cron refill re-queues it.
  }
  await logAudit(env, workspaceId, null, "crawl.start", site.id, seedUrl);
  return site;
}

/**
 * Daily Cron refill: re-queue pending frontier rows (queue messages
 * expire after 24h, so a stalled crawl is resumed from the frontier).
 * Returns how many messages were sent. Best effort; a failed send leaves
 * the row pending for the next refill.
 */
export async function refillCrawlQueue(env: Env): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT workspace_id, url, site_id, collection_id, depth FROM crawl_frontier
     WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`,
  )
    .bind(CRAWL_QUEUE_REFILL_LIMIT)
    .all<{
      workspace_id: string;
      url: string;
      site_id: string;
      collection_id: string;
      depth: number;
    }>();
  let sent = 0;
  for (const row of rows.results ?? []) {
    const site = await getCrawlSite(env.DB, row.workspace_id, row.site_id);
    if (!site || site.status !== "running") continue;
    try {
      await env.CRAWL_QUEUE.send({
        siteId: row.site_id,
        workspaceId: row.workspace_id,
        collectionId: row.collection_id,
        url: row.url,
        depth: row.depth,
      } satisfies CrawlQueueMessage);
      sent += 1;
    } catch {
      // Leave it pending for the next refill.
    }
  }
  return sent;
}
