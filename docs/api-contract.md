# SearchMesh API contract (phase 1)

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

## Search (keyword, phase 1)

- `GET /api/workspaces/:id/search?q=<query>&limit=10&offset=0` ->
  ```
  {
    "query": "string",
    "mode": "keyword",
    "degraded": false,
    "results": [
      {
        "chunk_id": "string",
        "document_id": "string",
        "collection_id": "string",
        "title": "string",
        "snippet": "string",
        "keyword_rank": 1,
        "semantic_rank": null,
        "rrf_score": null,
        "bm25": -1.23
      }
    ],
    "total": 42,
    "latency_ms": 12,
    "budget": { "name": "d1_reads", "remaining": 4499000, "limit": 4500000, "reset_at": "2026-12-01T00:00:00Z" }
  }
  ```
- `q` is required, at most 500 characters. `limit` defaults to 10, max 50.
- Snippets are built from the matched chunk text with the query terms marked
  by the client, never by returning raw HTML.
- The sample workspace is searchable at `GET /api/workspaces/sample/search`
  without a session.
- Search is read-only and never writes a row except the audit log (one row per
  search, batched, and only for signed-in workspaces; sample searches are not
  logged).

## Budgets (phase 1)

Tracked in the BudgetCounter Durable Object (SQLite) per workspace per day,
keyed by UTC date. The Worker checks before doing the work and records the
actual usage after.

- `d1_reads`: 5,000,000 per account per day (shared across the account's D1
  databases; SearchMesh keeps its own counter and stops at 4,500,000 to leave
  headroom for the account's other databases).
- `d1_writes`: 100,000 per account per day; SearchMesh stops at 90,000.
- `worker_requests`: 100,000 per day; counted per workspace, soft limit only
  (the Worker cannot stop Cloudflare from counting, so this meter is advisory).
- `neurons`: 10,000 per day; phase 1 uses none (no embeddings yet), the meter
  shows 10,000 remaining until phase 2.
- `GET /api/workspaces/:id/budgets` ->
  `{ "budgets": [ { "name", "used", "limit", "remaining", "reset_at" } ] }`.
  `reset_at` is always the next 00:00 UTC; the UI renders it in the viewer's
  timezone.

## Static app

- `GET /` serves the search-first home. `GET /health` returns
  `{ "ok": true, "version": "0.1.0" }`.
- The app is one page with views switched client-side: search, add source
  (upload wizard), jobs, collections, budgets, benchmarks (phase 5 stub that
  says measured numbers only, none yet), compare (phase 2 stub).
- Light and dark mode with a visible toggle, persisted in localStorage.
- Works at 390px width: no horizontal page scroll, search box full width.

## Versioning

- `version` in `GET /health` is the package version. Bump it on every PR
  that changes behaviour.

## UX alignment (searchmesh-ux-spec.md)

- Search home is the search box, not a dashboard. Strategy is a segmented
  control: `keyword | semantic | hybrid | adaptive`. Phase 1 serves
  `keyword` only; the other options render disabled with a note that they
  arrive in phase 2, except `adaptive` which behaves as `keyword` in phase 1
  and says so.
- `GET /api/workspaces/:id/search` accepts `strategy` and, from phase 2,
  `rerank=true`. The response `explain` object carries the detected query
  type, the keyword/semantic weights used, and a latency breakdown
  (`keyword_ms`, `embed_ms`, `vector_ms`, `fuse_ms`, `acl_ms`).
- Result cards show `Keyword #n` and `Semantic #n` badges (text, never
  colour alone) and an RRF score bar. Phase 1 results carry `keyword_rank`
  and `bm25`; `semantic_rank` and `rrf_score` are null until phase 2.
- The top bar shows a budget pill (`<used> / <limit>` for neurons) fed by
  `GET /api/workspaces/:id/budgets`. The Usage page renders the same data
  with per-meter status (OK, Watch at 70%, Near limit at 90%) and reset times
  converted to the viewer's timezone.
- Degraded states are data, not errors: when a budget is exhausted the
  search response sets `"degraded": true` and `"reason"` (for example
  "Semantic search paused until 7:00 PM ET, showing keyword results only"),
  and the UI shows it as a banner.
- The sample workspace id is `sample`. First run offers a 1,000-document
  BEIR SciFact slice as the sample corpus. It is searchable without sign-in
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
