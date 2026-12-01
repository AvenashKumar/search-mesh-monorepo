# SearchMesh

Open-source, privacy-first hybrid search: keyword (BM25) plus semantic search
fused with RRF, adaptive query routing, permission-aware retrieval, a REST
ingest API, an MCP server, a website crawler, and a benchmark page with
measured results. Not a chatbot.

Live at https://search.avenash-kumar.com (once deployed).

## Stack

- TypeScript, Hono on one API Worker; the web app is served as static assets
  from the same Worker.
- D1 + FTS5 for keyword search, metadata, ACLs, jobs, and audit.
- Vectorize (`bge-small-en-v1.5`, 384-d, one index with a `workspace_id`
  metadata filter) for semantic search.
- Workers AI for embeddings, reranking, and small LLM answers.
- R2 for originals. Queues for crawl and sync. Durable Objects with SQLite
  for MCP sessions and budget counters.
- Files are parsed and chunked in the browser. The 10 ms CPU limit rules out
  server-side parsing.

## Free plan only

Cloudflare Workers Free plan, no paid products, no AI Search (AutoRAG), no KV
as a query cache. Design limits are in `docs/api-contract.md` and measured in
`docs/spikes.md`. Past a daily cap, calls fail until 00:00 UTC (7 PM ET), so
every feature has a budget guard and a designed fallback: hybrid search falls
back to keyword-only when neurons are exhausted, and the UI says why.

## Layout

- `apps/api` - the Hono Worker, D1 migrations, wrangler config.
- `apps/web/public` - the static web app (search-first home, compare, add
  source, jobs, usage, benchmarks, sign-in, settings).
- `packages/shared` - types shared by the Worker and the web app.
- `docs/` - `api-contract.md` (the contract every piece builds against) and
  `spikes.md` (phase 0 measurements).

## Run locally

```sh
npm install
npm run dev
```

Local dev uses wrangler's local emulators for D1, R2, Vectorize, Queues, and
Durable Objects. Apply the migrations locally with:

```sh
npx wrangler d1 migrations apply searchmesh --local
```

## Secrets (names only, never values)

The Worker reads these from environment variables and GitHub Secrets:

- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` - GitHub Secrets for the
  deploy workflow (per repo).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` - Google OAuth for sign-in.
- `GH_CLIENT_ID`, `GH_CLIENT_SECRET` - GitHub OAuth for sign-in (on hold; GitHub rejects secret names starting with `GITHUB_`).
- `SESSION_SECRET` - signs the HttpOnly session cookie.

No secrets, tokens, account IDs, emails, or credentials of any kind are
committed to this repo. Placeholders in examples use obviously fake values
such as `YOUR_API_TOKEN`.

## Phases

0. Spikes (`docs/spikes.md`): FTS5 bm25 and D1 rows per chunk, CPU of a
   100-hit search, queue consumer CPU, Vectorize filter billing.
1. Foundations: workspaces, collections, browser-chunked upload, ingest API
   (202 + job id), D1 keyword search, search UI, sign-in.
2. Hybrid: embeddings, Vectorize, RRF, query router, rerank top 20, Compare.
   Done: live at https://search.avenash-kumar.com, version 0.2.0.
3. Security: workspace isolation, document ACLs, audit log, tests.
4. Crawler: same-site recursive crawl via Queues, robots.txt, sitemap.
5. Benchmarks: BEIR SciFact and NFCorpus, measured numbers only.
6. MCP server: search_knowledge, get_document, list_collections,
   get_document_chunks.
7. Federation coordinator with per-node timeouts and partial results.
