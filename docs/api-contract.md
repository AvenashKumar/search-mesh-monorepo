# SearchMesh API contract (phase 6)

This is the contract every piece of SearchMesh builds against. The frontend,
the Worker, and the tests all use these shapes. Change it only by agreement,
and update the other pieces in the same change.

## Principles

- One Worker (Hono) serves the API under `/api/*` and the web app as static
  assets from `apps/web/public`.
- Every table carries `workspace_id` from day one. Every query filters on it.
  No endpoint ever returns a row from another workspace.
- Every response is JSON. Errors use `{ "error": { "code": "string", "message": "string" } }`
  with the matching HTTP status.
- Every response carries budget headers so the UI can show meters:
  `X-SearchMesh-Budget-<name>: <remaining>/<limit>` and
  `X-SearchMesh-Reset-At: <ISO 8601 UTC>`. The UI converts the reset time to
  the viewer's timezone.
- When a daily budget is exhausted, the feature degrades instead of failing
  outright where a fallback exists. The response includes
  `"degraded": true` and a `"reason"` string the UI shows verbatim.
  Hybrid search with neurons exhausted falls back to keyword-only.

## Auth

- Signed HttpOnly session cookie `sm_session`. No passwords.
- `GET /api/auth/me` returns `{ "authenticated": false }` for visitors, or
  `{ "authenticated": true, "user": { "id", "name", "email", "provider" }, "workspaces": [...] }`.
- Sign in with Google only (phase 1). `GET /api/auth/google` starts the
  OAuth flow; `GET /api/auth/google/callback` completes it (server-side code
  flow) and sets the cookie. The exact redirect URI configured in the Google
  OAuth app is `https://search.avenash-kumar.com/api/auth/google/callback`.
  For local wrangler dev the Worker also accepts
  `http://localhost:8787/api/auth/google/callback` as the callback origin.
  Scope: `openid email profile`. `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` are GitHub Secrets on the repo (added 2026-11-30).
- GitHub SSO is HELD (decided 2026-11-30): do not build the GitHub OAuth
  flow, do not add a GitHub callback route, and do not require
  `GITHUB_CLIENT_ID` or `GITHUB_CLIENT_SECRET`. The sign-in UI shows
  "Sign in with Google" only. Leave a clear, commented placeholder where
  GitHub SSO will plug in later, but no GitHub auth code paths.
- `POST /api/auth/signout` clears the cookie.
- Visitors may search the public sample workspace (`sample`) without an
  account. Saving, uploading, and creating workspaces need sign-in.
- MCP clients do not use the session cookie. They use a personal
  read-only API token scoped to one user and one workspace, sent as
  `Authorization: Bearer YOUR_API_TOKEN`. Google SSO remains the web
  sign-in. See the MCP section below.
- OAuth client id and secret come from environment secrets, never from the
  repo: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`.
  `SESSION_SECRET` signs the session cookie and must be set as a GitHub
  Secret for production (local dev uses a generated value in `.dev.vars`).
  Until the Google credentials exist, the Google auth routes return 501
  `{ "error": { "code": "auth_not_configured" } }`.

## Workspaces and collections

- `POST /api/workspaces` `{ "name": "string" }` -> 201
  `{ "workspace": { "id", "name", "created_at" } }`. The caller becomes owner.
- `GET /api/workspaces` -> `{ "workspaces": [...] }` (only the caller's).
- `GET /api/workspaces/:id` -> `{ "workspace": {...} }`.
- `POST /api/workspaces/:id/collections` `{ "name": "string" }` -> 201
  `{ "collection": { "id", "workspace_id", "name", "created_at" } }`.
- `GET /api/workspaces/:id/collections` -> `{ "collections": [...] }`.
- Every read endpoint filters on the caller's workspace_id in the
  database query itself: collections, jobs, budgets, documents, and
  search (see the Security section). A read that names another
  workspace returns 404, never 403 and never that workspace's rows.

## Documents and ACLs (phase 3)

A document's allow-list lives in `document_acls`: one row per principal
that may read it. A principal is `"workspace"` (every member of the
document's workspace) or `"user:<user id>"` (one specific user). Ingest
writes one row per document: the uploader's user principal, or
`"workspace"` when there is no uploader (the seeded sample documents).
The workspace owner can change the allow-list; the owner always keeps
access and cannot remove themselves.

- `GET /api/workspaces/:id/documents` -> `{ "documents": [...] }`,
  newest first, limit 50. Only documents the caller may read are
  listed; the rest are not counted or named.
- `GET /api/workspaces/:id/documents/:documentId` ->
  `{ "document": { "id", "workspace_id", "collection_id", "title", "source", "created_at" },
     "chunks": [ { "id", "ord", "text" } ] }`.
  A document the caller may not read returns 404, never 403, and the
  denied read is written to the audit log.
- `GET /api/workspaces/:id/documents/:documentId/acl` (workspace owner
  only) -> `{ "document_id", "principals": ["user:<id>", "workspace"] }`.
- `PUT /api/workspaces/:id/documents/:documentId/acl`
  `{ "principals": ["workspace", "user:<id>"] }` (workspace owner only)
  -> `{ "document_id", "principals": [...] }`. Replaces the whole
  allow-list; the workspace owner's own principal is always kept. Each
  principal must be `"workspace"` or `"user:<user id>"`, at most 100
  principals. A non-owner gets 404. The change is written to the audit
  log.
- Search enforces the same allow-list in the database query: the
  keyword results query, the keyword count query, and the chunk
  re-read query each carry an `EXISTS` check on `document_acls`, so a
  document the caller may not read is never returned and never counted.
  A search that matches only hidden documents reports `total` 0.
- Ingest dedupe is allow-list aware too: re-uploading a document whose
  identical copy exists but is hidden from the uploader inserts a new
  copy instead of silently skipping the upload (which would reveal,
  through the job counts, that a matching document exists).

## Audit log (phase 3)

Security-relevant events are recorded in the D1 `audit_log` table with
actor (`user_id`), action, target (`target_id`), detail, and timestamp
(`created_at`). Events logged: `workspace.create`, `workspace.access_denied`
(a non-member, or a signed-out visitor, tried to read a non-public
workspace), `read.denied` (a member asked for a document whose
allow-list does not include them, or an id that does not exist; the two
are logged the same way), `acl.change`, `acl.access_denied`,
`auth.signin` (stored under the pseudo-workspace `"auth"`, since a
sign-in belongs to the account, not to one workspace), `search`
(signed-in searches only; sample searches are not logged),
`api_token.create`, `api_token.revoke`, and `mcp.tool_call` (phase 6,
one entry per MCP tool call, with the tool name and success or error in
the detail). Successful web reads are deliberately not logged: logging
each one would burn the D1 write budget on ordinary traffic. MCP tool
calls are the exception, because an AI assistant acting with a token is
exactly the traffic the workspace owner needs to be able to review.

- `GET /api/workspaces/:id/audit?limit=50` (workspace owner only) ->
  `{ "audit": [ { "id", "workspace_id", "user_id", "action", "target_id", "detail", "created_at" } ] }`,
  newest first, limit clamped to 1..100, default 50. A non-owner gets 404.
- Budget guard: every audit write first checks the `d1_writes` budget
  for one row and skips the write when the day's budget is exhausted,
  so the audit log can never push SearchMesh past its 90,000 writes per
  day stop point. Audit is best effort: a logging failure never breaks
  the request it logs.

## Security model (phase 3)

Isolation is enforced in three layers, and any one of them alone is
enough to keep workspaces apart:
1. The route checks workspace membership (`requireWorkspaceRead`):
   the sample workspace is public, every other workspace needs a
   signed-in member. A denied workspace read returns 404 (or 401 when
   signed out) and is audit-logged.
2. Every read query filters on `workspace_id` in D1, and every
   document read also carries the ACL `EXISTS` check above, so a bug
   in the route layer or in the application code cannot leak rows.
   Vectorize matches are re-checked the same way when their chunk text
   is re-read from D1.
3. Tests prove it: `src/search-isolation.test.ts` runs against a real
   local D1 and covers cross-workspace search, cross-workspace
   document fetch, ACL-denied document fetch, ACL share and revoke,
   the audit log, and a direct-D1 test that runs the app's SQL text
   with attacker-chosen parameters and no application code in between.

## Ingest

The browser parses and chunks files (plain text, markdown, HTML, PDF text
layer). The server never parses file bytes: the 10 ms CPU limit rules it out.

- `POST /api/workspaces/:id/ingest` body:
  `{ "collection_id": "string", "documents": [ { "title": "string", "source": "string", "chunks": [ { "text": "string", "ord": 0 } ] } ] }`
  Chunk limits: at most 200 chunks per request, at most 2,000 characters per
  chunk, at most 1 MB of chunk text per request. Larger uploads are split by
  the browser into several calls.
- Success: 202 `{ "job": { "id", "workspace_id", "status": "queued", "total_chunks", "done_chunks": 0, "created_at" } }`.
- The job is processed synchronously for small uploads (under 50 chunks) and
  via the ingest Queue for larger ones. Either way the client polls the job.
- `GET /api/workspaces/:id/jobs/:jobId` ->
  `{ "job": { "id", "status": "queued|running|done|failed", "total_chunks", "done_chunks", "error": null|string, "created_at", "updated_at" } }`.
- `GET /api/workspaces/:id/jobs` -> `{ "jobs": [...] }` newest first, limit 50.
- D1 rows written per chunk (measured 2026-11-30, docs/spikes.md): 5 rows
  written per chunk marginal (the chunk row plus its index entries plus
  the FTS row), about 6.3 per chunk all-in including the document and ACL
  rows amortised. One 200-chunk ingest costs about 1,260 rows written.
  Queue-based ingest is capped by Queue operations first: about 3,333
  chunks per day through the queue on the free plan (3 operations per
  delivered message), with synchronous processing for small uploads as the
  relief valve. The ingest path counts rows written and refuses the
  request with 429
  `{ "error": { "code": "budget_exceeded", "message": "Daily D1 write budget exhausted, try again after <reset>" } }`
  when the daily D1 write budget would be exceeded.

## Website crawl (phase 4)

A crawler fetches public pages from one site and indexes them the same way
uploads are indexed: the page text is chunked (2,000 chars per chunk) and
stored in D1, then embedded best effort into Vectorize. The crawl runs in
the Worker, not in the visitor's browser.

- `POST /api/workspaces/:id/crawl` body:
  `{ "collection_id": "string", "seed_url": "https://example.com/docs/", "max_depth": 2, "max_pages": 100, "include_patterns": ["/docs/"], "exclude_patterns": [], "respect_robots": true, "re_crawl_cron": null }`
  Only `collection_id` and `seed_url` are required. `max_depth` defaults to
  2 and is clamped to 0-3 (0 means the starting page only). `max_pages`
  defaults to 100 and is clamped to 1-1000. Patterns are matched as plain
  substrings of the page path: a page is crawled only if it contains an
  include pattern (when any are set) and contains no exclude pattern.
  `re_crawl_cron` is either null (one crawl) or `"0 2 * * *"` (daily, around
  2 AM UTC). Browser rendering (`use_browser_rendering`) is NOT wired in
  phase 4: sending it returns 400.
- Success: 202 `{ "crawl": { "id", "workspace_id", "collection_id", "seed_url", "status": "running", "max_depth", "max_pages", "respect_robots", "re_crawl_cron", "created_at" } }`.
  The seed URL is queued and the queue consumer fetches it.
- `GET /api/workspaces/:id/crawl` -> `{ "crawls": [...] }` newest first,
  limit 50. Each crawl carries a `counts` object:
  `{ "discovered", "fetched", "indexed", "skipped", "failed" }` counted
  from the frontier table. `GET /api/workspaces/:id/crawl/:crawlId` ->
  `{ "crawl": {...}, "counts": {...} }`.
- `POST /api/workspaces/:id/crawl/:crawlId/pause` sets status `paused`;
  the queue consumer skips pages for a paused crawl. `POST .../resume`
  sets it back to `running` and re-queues pending pages.
- How a page is processed (queue consumer, `processCrawlMessage`):
  the page is fetched with a 10 second timeout and a 5 MB cap; a
  non-HTML or failed fetch is marked `failed`; robots.txt (fetched once
  per site, cached in D1) is checked when `respect_robots` is set, and a
  disallowed page is marked `skipped`; the sitemap listed in robots.txt
  is followed for extra seeds; the page text is extracted with
  HTMLRewriter (a regex fallback covers plain node, i.e. tests); the
  content hash (SHA-256 of the text) is compared with the stored hash and
  an unchanged page is marked `skipped` without re-indexing; otherwise
  the old chunks are replaced and the new ones indexed. Same-origin links
  found on the page are enqueued up to `max_depth` and `max_pages`.
  The crawl finishes (`done`) when no frontier row is `pending` or
  `crawling`. A daily cron trigger (`0 2 * * *`) re-queues the seed of
  every crawl whose `re_crawl_cron` is set.
- Costs per page (estimates, shown live in the UI): about 3 chunks, so
  about 3 neurons and 3 vectors; about 8 D1 rows (1 document + 2 rows per
  chunk + 1 frontier row); 3 queue ops (send + poll + ack). A 100-page
  crawl costs about 300 neurons, 800 D1 rows, and 300 queue ops.
  Unchanged pages cost almost nothing on a re-crawl (hash compare only).
- Isolation: the frontier table is keyed by
  `(workspace_id, site_id, url)`, so a crawl in one workspace can never
  enqueue, fetch, or count a page in another workspace, and re-crawling
  the same site starts a fresh frontier under the new crawl id.

## Embeddings and Vectorize (phase 2)

- Every chunk is embedded at ingest time with Workers AI
  `@cf/baai/bge-small-en-v1.5` (384-d) and upserted to the Vectorize index
  `searchmesh-vectors` (cosine), in both the inline path and the queue
  consumer, since both go through the same ingest function. Embedding never
  fails an upload: when the AI or Vectorize binding is missing, when the
  neurons budget is exhausted, or when any call fails, the chunks stay
  embedded = 0 and the lazy backfill below picks them up later.
- Every vector carries metadata `workspace_id`, `chunk_id`, `document_id`,
  and `collection_id`, and every semantic query filters on `workspace_id`.
  The index has a string metadata index on `workspace_id` (created
  2026-11-30, before the first vector was written); without it Vectorize
  rejects a filtered query, and only vectors inserted after it exists are
  filterable. Chunk text is always re-read from D1 with a workspace
  filter, so a stale or wrong vector id can never leak another
  workspace's text.
- The Worker writes vectors through the Vectorize binding
  (`env.VECTORS.upsert`), the documented Workers path. It never calls the
  Vectorize REST insert endpoint: the Worker holds no Cloudflare API
  token, and the REST endpoint silently accepts a JSON
  `{"vectors": [...]}` body while inserting 0 vectors (phase 0 spike 4).
  Any future offline or scripted insert that uses the REST endpoint MUST
  use the documented NDJSON multipart form.
- Backfill: `chunks.embedded` (migration 0002) marks which chunks have a
  vector. The first semantic or hybrid search of a workspace embeds up to
  50 chunks with embedded = 0, oldest first, then runs the search. This
  is how the sample corpus, seeded in phase 1 before embeddings existed,
  gets vectors on the live site. Fresh seeds embed at seed time. Backfill
  is capped and best effort: a neurons shortfall or any failure skips it
  and the search still runs.
- Neuron accounting: the Worker counts estimated neurons per AI call
  against the 10,000 per day budget, using the published per-token rates
  (Workers AI pricing page, updated 2026-11-18, checked 2026-11-30):
  bge-small-en-v1.5 costs 1,841 neurons per 1M input tokens and
  bge-reranker-base costs 283 neurons per 1M input tokens. AI.run does
  not return token counts, so input tokens are estimated as
  ceil(characters / 4) and the result is rounded up to at least 1 neuron
  per call. This is SearchMesh's accounting estimate, not the provider
  bill; the Cloudflare Workers AI dashboard is the source of truth.
  Roughly, one 2,000-character chunk costs 1 neuron to embed, one query
  costs 1 neuron, and reranking 20 chunks costs about 3 neurons.

## Search (keyword, semantic, hybrid, adaptive; phase 2)

- `GET /api/workspaces/:id/search?q=<query>&limit=10&offset=0&strategy=keyword&rerank=true` ->
  ```
  {
    "query": "string",
    "mode": "keyword|semantic|hybrid",
    "degraded": false,
    "results": [
      {
        "chunk_id": "string",
        "document_id": "string",
        "collection_id": "string",
        "title": "string",
        "snippet": "string",
        "keyword_rank": 1,
        "semantic_rank": 2,
        "rrf_score": 0.01639,
        "rerank_score": 0.87,
        "bm25": -1.23
      }
    ],
    "total": 42,
    "latency_ms": 120,
    "explain": {
      "query_type": "question|keywords",
      "strategy": "keyword|semantic|hybrid|adaptive",
      "keyword_weight": 0.5,
      "semantic_weight": 0.5,
      "neurons_used": 4,
      "reranked": true,
      "latency": {
        "keyword_ms": 3,
        "embed_ms": 40,
        "vector_ms": 25,
        "fuse_ms": 45,
        "acl_ms": 2
      }
    },
    "budget": { "name": "d1_reads", "remaining": 4499000, "limit": 4500000, "reset_at": "2026-12-01T00:00:00Z" }
  }
  ```
- `q` is required, at most 500 characters. `limit` defaults to 10, max 50.
- Strategies: `keyword` (BM25 only), `semantic` (Vectorize only),
  `hybrid` (RRF fusion of both), `adaptive` (resolved by the router
  below). `mode` is the strategy that actually ran: adaptive resolved to
  keyword reports mode `keyword`; a degraded hybrid reports mode
  `keyword`. `explain.strategy` always carries the requested strategy.
- Weights: keyword 1 / 0, semantic 0 / 1, hybrid 0.5 / 0.5, adaptive from
  the router. The adaptive router rules: a question (ends with "?" or
  starts with who, what, when, where, why, how, is, are, can, does, do,
  should) resolves to hybrid with 0.2 keyword / 0.8 semantic; a short
  query of 1 to 3 terms resolves to keyword with 1 / 0; a longer
  declarative query (4+ terms) resolves to hybrid with 0.5 / 0.5.
- RRF fusion uses k = 60: score = keyword_weight / (60 + keyword_rank) +
  semantic_weight / (60 + semantic_rank). Each side contributes its top
  50 candidates. A result in one list only scores from that list.
  `rrf_score` is null for pure keyword and pure semantic results.
  `keyword_rank` is null for pure semantic results, `semantic_rank` is
  null for pure keyword results, and `bm25` is null for results that did
  not come from the keyword side.
- Reranking: `rerank=true` reranks the fused (or semantic) top 20 with
  `@cf/baai/bge-reranker-base` and orders results by rerank score, with
  the per-result score in `rerank_score` (null when not reranked).
  Reranking defaults on for hybrid and adaptive, off for keyword and
  semantic unless requested; an explicit `rerank=true` or `rerank=false`
  always wins. A rerank budget shortfall or failure skips reranking
  silently and the fused order stands, with `explain.reranked` false.
- `total` is the FTS match count for keyword, the number of Vectorize
  matches (at most 50) for semantic, and the size of the fused candidate
  set for hybrid. All three counts are ACL-filtered: they count only
  documents the caller may read, so a query that matches only hidden
  documents reports `total` 0.
- Latency: `keyword_ms` is the FTS query, `embed_ms` the query embedding,
  `vector_ms` the Vectorize query, `fuse_ms` fusion plus reranking,
  `acl_ms` the D1 re-read of chunk text with the workspace filter (the
  isolation re-check). `explain.neurons_used` counts the query embedding
  plus reranking, plus any backfill the search triggered.
- Degraded behavior: when the neurons budget is exhausted, or when the AI
  or Vectorize binding is missing, semantic and hybrid searches fall back
  to keyword-only with `"degraded": true` and a `"reason"` string the UI
  shows verbatim, for example "Semantic search paused until
  2026-12-01T00:00:00.000Z, showing keyword results only". The response
  still carries keyword results, mode `keyword`, and the requested
  strategy in `explain.strategy`.
- Snippets are built from the matched chunk text with the query terms marked
  by the client, never by returning raw HTML.
- The sample workspace is searchable at `GET /api/workspaces/sample/search`
  without a session.
- Search is read-only and never writes a row except the audit log (one row per
  search, batched, and only for signed-in workspaces; sample searches are not
  logged).

## Budgets (phase 2)

Tracked in the BudgetCounter Durable Object (SQLite) per workspace per day,
keyed by UTC date. The Worker checks before doing the work and records the
actual usage after.

- `d1_reads`: 5,000,000 per account per day (shared across the account's D1
  databases; SearchMesh keeps its own counter and stops at 4,500,000 to leave
  headroom for the account's other databases).
- `d1_writes`: 100,000 per account per day; SearchMesh stops at 90,000.
- `worker_requests`: 100,000 per day; counted per workspace, soft limit only
  (the Worker cannot stop Cloudflare from counting, so this meter is advisory).
- `neurons`: 10,000 per day; phase 2 uses them for chunk embeddings (1
  neuron per chunk as a rough estimate), query embeddings (1 neuron per
  search), and reranking (about 3 neurons per top-20 rerank). See the
  Embeddings section for the rates and the estimation method. When the
  budget is exhausted, semantic and hybrid search fall back to
  keyword-only and ingest leaves new chunks unembedded for the backfill.
- `GET /api/workspaces/:id/budgets` ->
  `{ "budgets": [ { "name", "used", "limit", "remaining", "reset_at" } ] }`.
  `reset_at` is always the next 00:00 UTC; the UI renders it in the viewer's
  timezone.

## Benchmarks (phase 5)

- Benchmarks are measured offline, never estimated. The runner is
  `apps/api/benchmark/run.bench.test.ts`, run with `npm run benchmark`
  in `apps/api`. It runs the real `runSearch()` against the BEIR test
  sets (SciFact and NFCorpus) on a local Miniflare D1 with the real
  migrations, with the AI and Vectorize bindings shimmed to the same
  models running locally. Full method, results, and the Vectorize
  budget reason for running offline are in `docs/benchmarks.md`.
- Results are committed as JSON: `apps/api/benchmark/results/<dataset>.json`
  (the record) and a served copy at
  `apps/web/public/benchmarks/<dataset>.json`, fetched by the Benchmarks
  page at `GET /benchmarks/<dataset>.json`. The page shows dashes when
  no run exists for a dataset.
- A run refuses to record degraded results: any search that comes back
  with `"degraded": true` aborts that strategy, so a fallback can never
  masquerade as a hybrid or semantic number.
- Live latency is measured separately with a small smoke test
  (`apps/api/benchmark/live-smoke.mjs`, 20 queries x 5 strategies
  against the public sample workspace), because the offline latency is
  sandbox wall-clock, not live Worker latency.

## MCP server and API tokens (phase 6)

MCP is a read-only front door for AI assistants. It reuses the web API
read paths, so workspace isolation, per-document ACL re-checks in D1,
denied reads as not-found, budget guards with keyword fallback, and
audit logging all carry over. There are no write tools.

### API tokens

- `POST /api/workspaces/:id/tokens` (signed-in workspace member) body
  `{ "name": "string", "expires_in_days": 90 }` -> 201
  `{ "token": "shown once", "api_token": { "id", "workspace_id", "name",
  "token_hint", "scope": "mcp:read", "expires_at", "revoked_at",
  "last_used_at", "created_at" }, "warning": "string" }`.
  `expires_in_days` may be omitted (default 90), an integer from 1 to
  365, or `null` for no expiry. The sample workspace cannot have tokens.
- `GET /api/workspaces/:id/tokens` (signed-in workspace member) ->
  `{ "tokens": [...] }` with only the caller's own tokens in that
  workspace. Plaintext tokens and token hashes are never returned.
- `DELETE /api/workspaces/:id/tokens/:tokenId` revokes one of the
  caller's own tokens -> `{ "token": {...} }`. Another user's token, or
  a token in another workspace, returns 404.
- Storage: D1 table `api_tokens` (migration `0005_mcp_tokens.sql`) holds
  the workspace id, user id, name, SHA-256 `token_hash`, last-four hint,
  scope, expiry, revocation, last-used, and creation timestamps. The
  plaintext token is never stored.
- Authentication re-checks expiry, revocation, scope, the user record,
  and workspace membership on every MCP call. Removing a user from the
  workspace disables their tokens immediately. Every failure returns the
  same generic 401, so a caller cannot tell which check failed.

### MCP endpoint

- `POST /mcp` is the canonical endpoint. `POST /api/mcp` is an alias.
  Transport is stateless Streamable HTTP: one JSON-RPC 2.0 message or a
  batch per POST, JSON responses, notifications answered with 202 and
  no body. GET and DELETE return 405. Supported protocol versions:
  `2025-06-18`, `2025-03-26`, and `2024-11-05`.
- Methods: `initialize`, `ping`, `tools/list`, and `tools/call`.
  Unknown methods return JSON-RPC error `-32601`, malformed JSON
  `-32700`, invalid requests `-32600`, and invalid tool-call params
  `-32602`. Tool execution failures return a tool result with
  `"isError": true` and a plain error message.
- Tools, all read-only:
  - `search_knowledge` `{ "query", "limit"?, "offset"?, "strategy"?,
    "rerank"? }`. Strategy defaults to `hybrid`. Returns the same
    search outcome shape as the web search API, including `degraded`
    and `reason` when the neuron budget forces keyword-only fallback.
  - `get_document` `{ "document_id", "max_chars"? }` -> document
    metadata, joined chunk text, `truncated`, and `chunk_count`.
  - `list_collections` `{}` -> the token workspace id and its
    collections.
  - `get_document_chunks` `{ "document_id", "limit"?, "offset"? }` ->
    document metadata, one page of chunks, and `total_chunks`.
- No tool accepts a workspace id. The token decides the workspace. If a
  client sends a different `workspace_id` anyway, the call fails as
  workspace not found and never widens the token scope.
- A document in another workspace, a document whose allow-list excludes
  the token owner, and a missing document all return the same tool
  error: `Document not found`.
- Every `tools/call` writes an `mcp.tool_call` audit entry through the
  budget-checked audit path. Search also writes the normal signed-in
  `search` audit entry, and denied document reads write `read.denied`.

## Static app

- `GET /` serves the search-first home. `GET /health` returns
  `{ "ok": true, "version": "0.6.0" }`.
- The app is one page with views switched client-side: search, add source
  (upload wizard), jobs, collections, budgets, benchmarks (live in phase 5:
  renders the committed runs from `/benchmarks/<dataset>.json`, dashes
  when no run exists), compare (live in phase 2: BM25,
  Vector, Hybrid, and Hybrid + rerank side by side for one query).
  Settings includes the phase 6 MCP token card: create, list, and revoke
  personal read-only tokens, plus a copyable MCP connect snippet. The
  plaintext token is shown once and kept only in page memory.
- Light and dark mode with a visible toggle, persisted in localStorage.
- Works at 390px width: no horizontal page scroll, search box full width.

## Versioning

- `version` in `GET /health` is the package version. Bump it on every PR
  that changes behaviour.

## UX alignment (searchmesh-ux-spec.md)

- Search home is the search box, not a dashboard. Strategy is a segmented
  control: `keyword | semantic | hybrid | adaptive`. All four are live in
  phase 2.
- `GET /api/workspaces/:id/search` accepts `strategy` and `rerank=true`.
  The response `explain` object carries the detected query type, the
  keyword/semantic weights used, the neurons used by this search, whether
  the results were reranked, and a latency breakdown (`keyword_ms`,
  `embed_ms`, `vector_ms`, `fuse_ms`, `acl_ms`).
- Result cards show `Keyword #n` and `Semantic #n` badges (text, never
  colour alone) and an RRF score bar. Keyword results carry `keyword_rank`
  and `bm25` with `semantic_rank`, `rrf_score`, and `rerank_score` null;
  semantic results carry `semantic_rank`; hybrid results carry all three
  plus `rerank_score` when reranked.
- The top bar shows a budget pill (`<used> / <limit>` for neurons) fed by
  `GET /api/workspaces/:id/budgets`. The Usage page renders the same data
  with per-meter status (OK, Watch at 70%, Near limit at 90%) and reset times
  converted to the viewer's timezone.
- Degraded states are data, not errors: when a budget is exhausted the
  search response sets `"degraded": true` and `"reason"` (for example
  "Semantic search paused until 7:00 PM ET, showing keyword results only"),
  and the UI shows it as a banner.
- The sample workspace id is `sample`. It holds 8 short documents about
  search itself (not a BEIR slice). It is searchable without sign-in
  and is never logged.
- File upload labels the browser step "Parsed on your device". The wizard
  shows what the upload adds to the free budget (vector storage, neurons,
  keyword-index writes) before indexing starts.
- Fonts are Inter for UI and JetBrains Mono for IDs, paths, and numbers.
  Light palette: page #F6F7F9, surface #FFFFFF, border #E1E4E8, ink #14171A,
  accent #2450D6, keyword badge #FBF0DC / #6B3A00, success #0F7B4B,
  warning #FFF4D6, critical #B3261E. Dark theme mirrors it. Corners 8 to
  12 px, 1 px borders, no shadows except the active segmented control.
- Keyboard: `/` focuses search, arrow keys move through results, Enter opens
  the detail drawer.
- The scope chip shows which collections are searched ("Searching: Payments
  KB, Support, Engineering"). The API never reveals that hidden results
  exist: a query that matches only documents the caller cannot read returns
  an empty result list, not a count.
