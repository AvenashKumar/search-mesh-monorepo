# SearchMesh

[![Live demo](https://img.shields.io/badge/live%20demo-search.avenash--kumar.com-2450D6)](https://search.avenash-kumar.com)
[![Version 0.6.0](https://img.shields.io/badge/version-0.6.0-2450D6)](https://github.com/AvenashKumar/search-mesh-monorepo#what-is-built-so-far)
[![Cloudflare Workers free plan](https://img.shields.io/badge/Cloudflare%20Workers-free%20plan-F38020)](https://github.com/AvenashKumar/search-mesh-monorepo#free-plan-only)
[![Deploy](https://github.com/AvenashKumar/search-mesh-monorepo/actions/workflows/deploy.yml/badge.svg)](https://github.com/AvenashKumar/search-mesh-monorepo/actions/workflows/deploy.yml)

SearchMesh is an open-source search engine you can run yourself. You put
your own documents in, and it finds the right ones when you ask a question
or type keywords. It is privacy-first: your documents stay in your own
workspace, and nobody else's search can ever see them. It is not a chatbot;
it finds documents, it does not chat.

### Try it now: [search.avenash-kumar.com](https://search.avenash-kumar.com)

No account needed. The demo holds 8 short documents about search itself,
and sample searches are never logged. Try "how does BM25 rank documents",
then switch between Keyword, Semantic, Hybrid, and Adaptive to watch the
same query rank four different ways. Eight documents prove the plumbing
runs, not that hybrid search wins at scale. For that evidence, read the
measured benchmarks below, which use thousands of documents.

<!-- Screenshots go here once real captures are uploaded to docs/images/.
     They are binary files, so they cannot ride along with a text-only push,
     and a mockup would not be honest. Suggested three, with the markdown
     ready to uncomment:
     ![Searching the sample corpus](docs/images/search.png)
     ![One query, four strategies side by side](docs/images/compare.png)
     ![Measured BEIR benchmarks](docs/images/benchmarks.png) -->

| If you want to | Go here |
| -------------- | ------- |
| Search something right away | [Live demo](https://search.avenash-kumar.com) |
| See keyword and semantic disagree | [Compare view](https://search.avenash-kumar.com/#/compare), one query and four strategies side by side, all live against the API |
| Check whether hybrid actually helps | [Benchmarks in the app](https://search.avenash-kumar.com/#/benchmarks) and the [full method in docs/benchmarks.md](docs/benchmarks.md) |
| Let an AI assistant search your documents | [MCP, in plain language](#11-mcp-letting-an-ai-assistant-search-for-you), then the [connect snippet](#phase-6-mcp-server-done-version-060) |
| Run your own copy | [Run locally](#run-locally) |
| Read the contract every piece builds against | [docs/api-contract.md](docs/api-contract.md) |

The headline result, measured 2026-12-05 on the standard BEIR test sets:
hybrid search scored NDCG@10 0.7273 on SciFact and 0.3658 on NFCorpus,
beating keyword-only and vector-only search on both. Reranking did not
help on either set, and this README says so plainly instead of hiding it.
What NDCG means, and why the quality run happens offline, is explained in
[Phase 5](#phase-5-benchmarks-done-version-050).

### When not to use this

Honesty saves everyone time, so here is where SearchMesh loses today.

- **You need a large corpus or heavy traffic.** Everything here is sized
  for Cloudflare's Workers Free plan, with daily budgets and designed
  fallbacks. Past those budgets, semantic search drops to keyword-only
  until the next day. A hosted engine or a paid plan will not do that.
- **You want typo tolerance, faceting, or instant-as-you-type search.**
  None of those are built. Engines built for product search do them well.
- **You want a client library in your language, or support you can call.**
  There is an HTTP API and an MCP endpoint, and that is all.
- **You want a one-click deploy today.** There is not one yet. Running
  your own copy means editing the Wrangler config for your own domain
  and resources, and creating Google OAuth credentials if you want
  sign-in. [Run locally](#run-locally) covers local development, and it
  warns you where local development cannot exercise the real vector path.
- **You need a license before you can use it.** See [License](#license)
  at the bottom. That decision is still open, and it matters.

Use it when you want search you own and can read end to end: permissions
checked inside the database query, an AI assistant that can look but
cannot touch, and no bill per query.

## How search works here

If you are new to search, here is the whole idea in plain language. There
are two ways to find a document, and SearchMesh uses both, then combines
them.

### 1. Keyword search (BM25)

Keyword search looks for the exact words you typed. If you search for
"BM25 ranking", it finds documents that contain the words "BM25" and
"ranking", and it ranks them with a formula called BM25. The formula gives
more points when a word appears often in a document, and more points when
the word is rare across all documents (a rare word is a stronger clue than
a common one like "the"). It is like Ctrl+F, but ranked instead of just
matching.

Under the hood, keyword search runs on D1, which is Cloudflare's
serverless SQLite database, using its built-in full-text index called FTS5.
FTS5 keeps a list of every word and which documents contain it, so a
keyword search is a fast lookup, not a scan of every document.

### 2. Semantic search (embeddings and vectors)

Semantic search finds documents by meaning, not by exact words. It works
by turning every piece of text into a list of 384 numbers, called an
embedding (or vector). Texts with similar meaning get similar numbers, so
"dog" and "puppy" end up close together even though the words are
different. When you search, your query is turned into the same kind of
list of numbers, and the system finds the document numbers closest to it.

The numbers are made by a small AI model called bge-small-en-v1.5, run on
Workers AI (Cloudflare's way to run AI models). The numbers are stored in
Vectorize, Cloudflare's vector database, which is built to find the
nearest numbers quickly. Each stored vector is tagged with the workspace
it belongs to, so a search only ever returns vectors from your workspace.

Making embeddings costs a resource called neurons. Workers AI gives
10,000 neurons a day on the free plan, and each chunk of text costs a
few neurons to embed. When the daily neurons run out, semantic search
pauses and the system falls back to keyword-only search, and the UI says
so plainly.

### 3. Hybrid search (RRF fusion)

Hybrid search runs keyword search and semantic search at the same time,
then merges the two ranked lists into one. The merging method is called
Reciprocal Rank Fusion, or RRF. It works by giving each result points
based on its position in each list: 1st place gets more points than 10th
place, and a result that ranks well in both lists gets points from both.
The formula is 1 / (60 + rank), summed over both lists, so a document
that is 1st in keyword and 2nd in semantic beats a document that is 1st
in only one list. The number 60 is a constant called k; it keeps the
scores from being dominated by a single list.

### 4. Reranking

After hybrid search merges the lists, the top 20 results are passed to a
second, smarter model called bge-reranker-base. It reads your query and
each result together, one pair at a time, and gives each pair a relevance
score. This is slower than the first pass but more accurate, because the
model actually compares the query to the text instead of just comparing
numbers. The final order is the reranked order.

### 5. Adaptive routing

Adaptive routing picks the strategy for you based on what you typed. A
question ("how does BM25 rank documents?") goes to hybrid search with
more weight on meaning. A short query of one to three words ("BM25") stays
keyword-only, because exact words are the best clue. A longer statement
goes to hybrid with equal weight. The routing is a small set of rules,
not a model, so it is fast and predictable.

### 6. Workspaces and permissions

A workspace is a private space that holds your documents. Every document,
chunk, and search result carries the workspace it belongs to, and every
query filters on it, in the keyword search, in the vector search, and
again when the text is read back. That means a search can never return
another workspace's documents. The sample workspace is public and holds
the demo documents; your own workspaces need sign-in.

### 7. Per-document access lists (ACLs)

Inside a workspace, each document has its own allow-list, called an
access control list, or ACL. An allow-list is just a list of who may
read that document. There are two kinds of entries on the list: the
word `workspace`, which means every member of the workspace, and
`user:` followed by one person's id, which means just that person.
When you upload a document, only you are on its allow-list, so other
members of the workspace cannot see it until the workspace owner adds
them (or adds `workspace` to share it with everyone in the workspace).
The owner of a workspace can always read and change every allow-list in
it, and can never remove themselves from one.

The important part is where the check happens. The allow-list is not
checked only in the application code after the database has already
returned the rows. It is checked inside the database query itself: the
query says, in effect, "give me rows from this workspace AND only
documents whose allow-list includes this caller". That way, even if the
application code has a bug and asks for the wrong thing, the database
still refuses to hand over rows the caller may not read. A search that
matches only documents you cannot read returns an empty list and a
total of zero, not a count that would reveal hidden documents exist.

### 8. The audit log

The audit log is a diary of security-relevant events, stored in the
database. Each entry records who did it (the user id), what happened
(the action, such as `read.denied` or `acl.change`), which document or
workspace it was about, and when. It records denied reads (someone
asking for a document they cannot read), denied workspace access,
allow-list changes, sign-ins, and signed-in searches. It deliberately
does not record every successful read, because writing a diary entry
for every search would burn through the daily database write budget on
ordinary traffic. The workspace owner can read the log for their
workspace; nobody else can. Every diary entry first checks the daily
write budget and skips itself if the budget is used up, so logging can
never push the system past its limit of 90,000 database writes a day.

### 9. Chunking

Documents are split into small pieces called chunks (up to 2,000
characters each) before they are searched. This happens in your browser,
not on the server, because the Worker has a 10 ms CPU limit per request
and parsing files on the server would blow past it. Each chunk is stored
in D1 with its text, and its embedding is stored in Vectorize.

### 10. Crawling a website

A crawler is a program that fetches pages from a website and indexes
them, the way a search engine does. You give it a starting URL and it
follows the links on that page to find more pages, up to a depth limit
(how many links away from the start it may go) and a page limit (how
many pages it may fetch in total). A polite crawler reads robots.txt
first: that is a small file a site owner puts at the root of their site
to say which paths crawlers may and may not visit, and SearchMesh obeys
it when you tick the box. It also reads the sitemap, a file listing the
site's pages, for extra starting points. Crawled pages are chunked and
indexed exactly like uploaded files, and they land in your workspace
only, so another workspace can never see them. To keep re-crawls cheap,
each page's text is fingerprinted with a SHA-256 hash (a short string
that changes completely if even one character changes); if the
fingerprint matches the stored one, the page is skipped. Crawling runs
through a queue, a waiting line of small messages, so fetching pages
never blocks a search.

### 11. MCP: letting an AI assistant search for you

MCP stands for Model Context Protocol. It is a shared language that lets
an AI assistant ask another program for help. Think of it like a menu in
a restaurant. SearchMesh publishes a short menu of things it can do, the
assistant reads the menu, and when it needs information it orders one
item from the menu. Each menu item is called a tool.

SearchMesh offers four tools, and all four only read:

- `search_knowledge`: search your workspace, using the same hybrid
  ranking as the web page.
- `get_document`: read one document by its id.
- `list_collections`: list the collections in your workspace.
- `get_document_chunks`: read the chunks of one document, a page at a
  time.

There is no tool to upload, change, or delete anything. An assistant
using MCP can look, but it cannot touch.

How does the assistant prove it is allowed to look? With an API token.
A token is a long random password made for one job. You create it in
Settings while signed in with Google. It belongs to you and to one
workspace, it is shown to you once, and SearchMesh stores only a
fingerprint of it, called a hash. A hash is a one-way scramble: the same
token always makes the same fingerprint, but nobody can turn the
fingerprint back into the token. So even if somebody read the database,
they would not get a usable token. You can give the token an expiry date,
and you can revoke it in Settings at any time. Revoking is like changing
the lock: every copy of that token stops working at once.

The important safety rule is that MCP is a new front door, not a side
door. A token search runs through the exact same code as a web search.
It filters on your workspace, it checks each document's allow-list inside
the database query, and it obeys the same daily budgets. If the AI
neurons run out, MCP search falls back to keyword-only and says why,
just like the web page. If the assistant asks for a document you may not
read, it gets the same "Document not found" answer as if the document
did not exist, so it cannot even learn that a hidden document is there.
Every tool call is written to the audit log, with the same budget guard
as every other audit entry.

## What is built so far

### Phase 0: Spikes (measured, not guessed)

Before building, four small experiments measured the real limits, and the
results are in `docs/spikes.md`. Keyword search over 100 documents took
2 to 5 ms. Writing one chunk costs about 5 to 6 database rows. The queue
can process about 3,333 chunks a day on the free plan. Vectorize charges
by how many dimensions a query scans, and filtering by workspace does not
change the cost.

### Phase 1: Foundations (live)

Workspaces and collections, upload with browser-side chunking, an ingest
API that accepts documents and returns a job id, keyword search over D1
FTS5, the search UI, and sign-in with Google. The sample workspace holds
8 short documents about search itself (BM25 ranking, SQLite FTS5,
Cloudflare D1, Workers, Durable Objects, reciprocal rank fusion, Queues,
and Vectorize), so a first-time visitor can search without an account.
The sample query button loads "how does BM25 rank documents", which
returns results in every search mode.

### Phase 2: Hybrid search (live)

The API now does embeddings, Vectorize semantic search, RRF fusion,
rule-based routing, and reranking of the top 20, with a keyword-only
fallback when neurons run out. It is live at version 0.2.0. The web UI
is done too: all four strategy buttons (Keyword, Semantic, Hybrid,
Adaptive) work and send the strategy to the API, the "Rerank top 20"
checkbox sends an explicit on/off and respects the 90 percent neuron
guard, and every result shows its real Keyword rank, Semantic rank, and
RRF score from the API (a dash when one side did not rank it, never a
made-up number), plus a rerank score when it was reranked. The Explain
panel shows the real weights, the mode that actually ran, the neurons
the search used, and the latency breakdown. The Compare screen runs one
query four ways side by side (BM25, Vector, Hybrid, Hybrid plus
rerank), and clicking a result follows it across the columns, showing
its rank in each one. The sample query button loads "how does BM25 rank
documents", which returns results in every search mode.

### Phase 3: Security (live)

Workspace isolation is now enforced in the database query itself, not
just in the application code: every read (search, document fetch,
collection list, job status, budgets) filters on the caller's
workspace in D1, and every document read also checks the document's
allow-list in the same query. Documents have per-document allow-lists
(see section 7 above): by default only the uploader can read a
document, and the workspace owner can share it with the whole
workspace or with specific users, and revoke that sharing. Denied
reads, denied workspace access, allow-list changes, and sign-ins are
recorded in an audit log the workspace owner can read (see section 8
above), with every audit write guarded by the daily D1 write budget so
logging stops at 90,000 writes a day instead of blowing past it.
Automated tests against a real local database prove a user never
receives another workspace's chunks or documents: cross-workspace
search, cross-workspace document fetch, an allow-list-denied fetch, and
a test that runs the app's own SQL directly against the database with
no application code in between, to prove the WHERE clause itself
enforces the isolation. It is live at version 0.3.0.

### Phase 4: Website crawler (live)

You can now point SearchMesh at a website and have it index the site for
you. In the Add source wizard, pick Website and enter a starting URL, a
max depth (0 means only that page, 2 means the page plus two levels of
links), a max page count (up to 1,000), optional include and exclude
patterns (matched against the page path), and whether to respect
robots.txt. You can also ask it to re-crawl daily. Before you start, the
page shows a live budget estimate: about 3 chunks per page, so about 3
neurons and 3 vectors per page, about 8 database rows per page, and 3
queue operations per page.

How it works, step by step. Starting a crawl writes a row in a table
called crawl_sites and puts the starting URL on a queue (a queue is a
waiting line of small messages: the Worker puts a message on the line
and a separate consumer picks it up and does the work, so the crawl
never blocks a search). The consumer fetches the page with a 10 second
timeout and a 5 MB cap, and skips it if it is not HTML. It reads the
site's robots.txt, a file a site owner uses to say which paths crawlers
may visit, and skips pages the file disallows. It also reads the
sitemap, a list of the site's pages, for extra starting points. It
pulls the readable text out of the page with HTMLRewriter, a built-in
tool that walks through HTML and hands you the text and the links, and
it only follows links that stay on the same site (same scheme, host, and
port). Before re-indexing a page it takes a fingerprint of the text, a
SHA-256 hash, and compares it with the one it stored last time: if the
text has not changed, the page is skipped, which makes a daily re-crawl
cheap. Changed pages have their old chunks replaced with fresh ones.
The Jobs page shows every crawl live, with five counters (discovered,
fetched, indexed, skipped, failed) and Pause and Resume buttons. A
paused crawl stops fetching until you resume it. One thing is not wired
yet: browser rendering, for pages that only appear after JavaScript
runs, returns a clear 400 error instead of silently pretending to work.

It is live at version 0.4.0.

### Phase 5: Benchmarks (done, version 0.5.0)

How do you know a search engine is actually good? You test it against
a standard test set and write down the scores. That is what a
benchmark is: a fixed pile of documents, a fixed list of questions,
and a fixed list of human judgments saying which documents answer
each question. The engine searches, and its answers are scored
against the judgments, so a better engine gets a better number and
nobody has to take anyone's word for it.

SearchMesh uses BEIR, the standard test sets for search engines. Two
of them:

- **SciFact**: 5,183 scientific abstracts, 300 test questions.
- **NFCorpus**: 3,633 medical abstracts, 323 test questions.

Three quality scores are reported, all looking only at the first 10
results:

- **NDCG@10**: how well the ranking matches the ideal ranking, with
  higher positions worth more. 1.0 is perfect, 0 means nothing
  relevant in the top 10. This is the headline score.
- **Recall@10**: what fraction of the relevant documents show up in
  the top 10 at all.
- **MRR**: 1 divided by the position of the first relevant document,
  averaged over questions. 1.0 means the first result was relevant
  every time.

Latency is reported too (p95 means 95% of queries were faster than
that number).

Why the quality run happens offline: Vectorize, the service that
stores vectors, charges by queried dimensions, and the free plan
allows 30 million a month. Running thousands of test questions
against thousands of stored vectors would blow that budget. So the
benchmark runs the engine locally with the same models (the same
embedding model and the same reranker model, run on this machine
instead of on Workers AI) and an exact nearest-neighbour search
instead of Vectorize's approximate one. Same models, same vectors,
same ranking. Live latency is measured separately with a small smoke
test against the live site, where the cost is tiny.

What the run found, measured 2026-12-05 (full numbers in
`apps/api/benchmark/results/`, and on the Benchmarks page of the web
app):

| Dataset | Strategy | NDCG@10 | Recall@10 | MRR |
| ------- | -------- | ------: | --------: | --: |
| SciFact | BM25 (keyword) | 0.6879 | 0.8212 | 0.6506 |
| SciFact | Vector search | 0.7072 | 0.8256 | 0.6755 |
| SciFact | Hybrid RRF | 0.7273 | 0.8554 | 0.6931 |
| SciFact | Hybrid + rerank | 0.7123 | 0.8696 | 0.6695 |
| SciFact | Adaptive + rerank | 0.7123 | 0.8696 | 0.6695 |
| NFCorpus | BM25 (keyword) | 0.3250 | 0.1555 | 0.5251 |
| NFCorpus | Vector search | 0.3393 | 0.1645 | 0.5283 |
| NFCorpus | Hybrid RRF | 0.3658 | 0.1741 | 0.5727 |
| NFCorpus | Hybrid + rerank | 0.3314 | 0.1667 | 0.5234 |
| NFCorpus | Adaptive + rerank | 0.3259 | 0.1597 | 0.5235 |

Three things stand out. First, hybrid search wins on both sets:
combining keyword and vector results beats either one alone, which
is the whole point of building a hybrid engine. Second, reranking
did not help on these two sets: it found a few more relevant
documents on SciFact (Recall@10 went up) but pushed the best
answers down slightly, so the headline score went down. That is a
real measured result, not a bug, and it is why the benchmark
exists: to find out what actually helps instead of assuming.
Third, the adaptive router picked hybrid for every SciFact question
(its scores are identical to hybrid + rerank) and mostly keyword
search for NFCorpus (its scores land near BM25). The router's
choices differ by corpus, and the numbers show it.

Running it yourself: `npm run benchmark` in `apps/api`. It takes a
few hours on a small machine (embedding a corpus and reranking
hundreds of long passages is slow), and it is resumable: if it is
interrupted, re-running it picks up from the saved partial results
instead of starting over. Only measured numbers are ever written
out; a degraded result (the keyword fallback wearing another
strategy's name) aborts the run instead of being recorded.

Two bugs the benchmark found and fixed along the way, both in the
engine, not the test. First, D1 allows at most 100 bound variables
per statement, and two places built longer lists than that, so a
bulk embed failed after the embedding work was done and a hybrid
search with 100 fused candidates failed its detail fetch. Both now
batch in groups of 50, with regression tests. Second, a document-id
mix-up in the runner scored every result as zero: the engine
returns its own document ids and the BEIR judgments use BEIR ids,
so results have to be mapped back before scoring. The runner now
does that, and refuses to record a run whose recall is zero
despite results being returned.

The details, the method, and the live latency smoke test are in
`docs/benchmarks.md`.

It is live at version 0.5.0.

### Phase 6: MCP server (done, version 0.6.0)

AI assistants can now search SearchMesh through MCP, explained in plain
language in section 11 above. The endpoint is `POST /mcp` on the same
Worker and domain as the web app. It speaks stateless Streamable HTTP:
the client sends one JSON-RPC message and gets one JSON answer back.
Stateless means the server does not need to remember a conversation
between requests, which keeps it simple and cheap on the free plan.
Clients can send `initialize`, `ping`, `tools/list`, and `tools/call`.
The four read-only tools are `search_knowledge`, `get_document`,
`list_collections`, and `get_document_chunks`.

Sign-in for the web page is still Google. MCP clients use a personal
read-only API token instead, created in Settings. A token is scoped to
one user and one workspace, shown once, stored only as a SHA-256 hash in
D1, and revocable in Settings. It can expire after 30, 90, or 365 days,
or never, if you choose that. Removing the user from the workspace also
disables their tokens right away, because membership is checked again on
every MCP call.

The permission rules did not get a second copy for MCP. Search calls the
same `runSearch` code as the web API, document reads use the same
ACL-checked reader, and collection lists use the same workspace-filtered
query. That is deliberate: one read path means one place where isolation
and allow-lists are enforced, so a fix or a test covers both doors.
Automated tests prove a token for workspace A cannot search, list, or
read workspace B, an allow-list denial looks like a missing document,
revoked and expired tokens fail, tool calls land in the audit log, and
hybrid search falls back to keyword-only when the neuron budget is
exhausted.

Settings shows a connect snippet for Claude Desktop style clients using
the `mcp-remote` bridge. It looks like this, with a placeholder where
your real token goes:

```json
{
  "mcpServers": {
    "searchmesh": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://search.avenash-kumar.com/mcp",
        "--header",
        "Authorization: Bearer YOUR_API_TOKEN"
      ]
    }
  }
}
```

Other MCP clients that support remote HTTP servers can use the same
endpoint directly and send the token in an `Authorization: Bearer`
header. Treat the token like a password: anyone holding it can read the
documents you can read in that one workspace until it expires or you
revoke it.

### Phase 7: Federation (planned)

A coordinator that queries several SearchMesh nodes at once, with a
timeout per node, and merges partial results when a node is slow or down.

## Stack

- TypeScript, Hono on one API Worker. The web app is served as static
  assets from the same Worker.
- D1 + FTS5 for keyword search, metadata, permissions, jobs, and audit.
- Vectorize (`bge-small-en-v1.5`, 384 numbers per vector, one index with a
  `workspace_id` tag on every vector) for semantic search.
- Workers AI for embeddings, reranking, and small LLM answers.
- R2 for storing original uploaded files. Queues for crawl and sync work.
  Durable Objects with SQLite for budget counters. The MCP endpoint is
  stateless HTTP on the same Worker, so it needs no session storage.
- Files are parsed and chunked in the browser. The 10 ms CPU limit rules
  out server-side parsing.

## Free plan only

Cloudflare Workers Free plan, no paid products, no AI Search (AutoRAG), no
KV as a query cache. Design limits are in `docs/api-contract.md` and
measured in `docs/spikes.md`. Past a daily cap, calls fail until 00:00 UTC
(7 PM ET), so every feature has a budget guard and a designed fallback:
hybrid search falls back to keyword-only when neurons are exhausted, and
the UI says why.

## Layout

- `apps/api` - the Hono Worker, D1 migrations, wrangler config.
- `apps/web/public` - the static web app (search-first home, compare, add
  source, jobs, usage, benchmarks, sign-in, settings). The logo is
  `logo.svg` (a magnifying glass with a mesh of connected nodes, in brand
  blue #2450D6); the same file is the favicon, with `favicon.png` (48x48)
  and `apple-touch-icon.png` (512x512) as fallbacks.
- `packages/shared` - types shared by the Worker and the web app.
- `docs/` - `api-contract.md` (the contract every piece builds against)
  and `spikes.md` (phase 0 measurements).

## Run locally

```sh
npm install
npm run dev
```

Local dev uses wrangler's local emulators for D1, R2, Vectorize, Queues,
and Durable Objects. Apply the migrations locally with:

```sh
npx wrangler d1 migrations apply searchmesh --local
```

Note: the real vector path does not run under local wrangler dev, because
the AI binding needs remote access. Verify semantic and hybrid search on
the deployed Worker. Also note that newly added vectors take a few minutes
to become searchable in Vectorize, so a semantic search right after an
upload can return nothing and then work a few minutes later. That is
Vectorize catching up, not a bug.

## Secrets (names only, never values)

The Worker reads these from environment variables and GitHub Secrets:

- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` - GitHub Secrets for the
  deploy workflow (per repo).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` - Google OAuth for sign-in.
- `GH_CLIENT_ID`, `GH_CLIENT_SECRET` - GitHub OAuth for sign-in (on hold;
  GitHub rejects secret names starting with `GITHUB_`).
- `SESSION_SECRET` - signs the HttpOnly session cookie.

No secrets, tokens, account IDs, emails, or credentials of any kind are
committed to this repo. Placeholders in examples use obviously fake values
such as `YOUR_API_TOKEN`.

## License

No license file yet, and that is a real gap rather than a formality. This
README calls SearchMesh open source, but without a license nobody has
clear permission to reuse the code, and careful teams and most directories
will skip it. Choosing between options like MIT and Apache-2.0 is the
author's decision, so this section flags it instead of guessing. Until a
license lands, please open an issue before reusing code from this repo.
Reading it, running the demo, and filing issues need no permission at all.
