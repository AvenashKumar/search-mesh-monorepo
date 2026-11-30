# SearchMesh phase 0 spikes

Measured 2026-11-30. Every number below was measured on that date by the
method stated next to it. Nothing here is estimated, except where a line is
explicitly labelled "arithmetic" (a calculation from a documented formula,
not a measurement).

Environment for spikes 1-3: local `wrangler dev --local` (workerd /
miniflare), wrangler 4.169.1, workerd 1.20261127.1, miniflare
5.20261127.1-beta, Node v24.22.1, SQLite 3.45.1 for the offline cross-check.
D1 schema: `apps/api/migrations/0001_init.sql`. No deployed Worker exists
yet, so nothing in spikes 1-3 touched the Cloudflare cloud. Spike 4 did
use the Cloudflare API (one small test Vectorize index, see below).

Spike code lives in `apps/api/src/spike/worker.ts` (the measurement Worker),
`apps/api/src/spike/gen.py` (the corpus generator) and
`apps/api/spike/wrangler.toml` (spike-only config). None of it is part of
the shipped API: `apps/api/wrangler.toml`, the migration, and
`docs/api-contract.md` were not changed. Delete the `src/spike/` directory
when phase 0 is done. The cloud resource created for spike 4 is listed at
the end of spike 4 so it can be deleted later.

## Spike 1: FTS5 bm25() ranking quality and D1 rows written per chunk

### Corpus

Generator: `apps/api/src/spike/gen.py`, deterministic (seed 42). 100 short
documents, 10 topics x 10 docs, 3 to 5 chunks per doc, 390 chunks total.
Each chunk is about 45 words, about 60 percent topic vocabulary and 40
percent shared filler words, so topics are separable but docs inside one
topic are near-duplicates by design. FTS5 table `chunks_fts` is the
external-content index from migration 0001, tokenize `porter unicode61`.

### Ranking quality

Method: the same corpus was loaded into SQLite 3.45.1 via the migration
plus the generated inserts, and into local D1 via the spike Worker
`/spike/seed`. Queries were run as
`SELECT ... FROM chunks_fts JOIN chunks ... WHERE chunks_fts MATCH ?
ORDER BY bm25(chunks_fts) LIMIT 3` (SQLite) and the equivalent in the
Worker. Top 3 titles were recorded.

| Query | Top 3 results (titles) | Sensible? |
| --- | --- | --- |
| `refund payment` | payments refund guide 10, 9, 1 (bm25 top -8.398) | Yes |
| `reset password` | password reset guide 4, 5, 4 (bm25 top -7.111) | Yes |
| `track parcel delivery` | shipping tracking guide 4, 3, 6 (bm25 top -12.388) | Yes |
| `invoice vat tax` | invoice tax guide 7, 10, 7 (bm25 top -12.067) | Yes |
| `api rate limit throttle` | api ratelimit guide 9, 8, 4 (bm25 top -16.098) | Yes |
| `cancel subscription renewal` | subscription cancel guide 2, 6, 7 (bm25 top -12.114) | Yes |
| `webhook signature retry` | webhook events guide 3, 5, 3 (bm25 top -11.817) | Yes |
| `delete account erase data` | account delete guide 9, 4, 1 (bm25 top -12.357) | Yes |

8 of 8 queries return the correct topic in all top 3 slots. Two honest
caveats. First, within a topic the ordering is arbitrary: docs inside one
topic share the same vocabulary by construction, so bm25 cannot rank them
meaningfully, and the top doc varies between runs. Topic-level precision
is what this corpus can show, not within-topic ranking. Second, the
query `reset forgotten password` returned 0 rows, because the corpus uses
"forgot password", not "forgotten", and Porter stemming does not conflate
"forgotten" with "forgot". That is a corpus wording gap, not a bm25
failure, and it shows real users will hit the same stem-mismatch edge on
inflected query words.

Controls: stopword-only query `the` matches 225 of 390 chunks; a query
with no matching vocabulary, `quasar telescope`, matches 0 chunks.

### Rows written per chunk

Method: D1 `meta.rows_written` returned by the spike Worker. Two
measurements, both local D1 via `wrangler dev --local` on 2026-11-30.

1. Marginal cost, isolated: `/spike/write-batch?n=10` inserts 10 fresh
   chunks plus their 10 FTS rows for an existing document in one D1 batch.
   Result, reproduced twice: 50 rows written for 10 chunks, exactly 5.00
   rows written per chunk. Per-statement breakdown: each chunk INSERT
   reports 4 rows written (the row plus its index entries), each FTS
   INSERT reports 1.
2. Full seed, all-in: `/spike/seed` inserted 100 documents, 390 chunks,
   390 FTS rows, 100 document ACL rows, 1 job row, 1 workspace and 1
   collection row in 884 statements. Result: 2,460 rows written total,
   which is 6.31 rows written per chunk all-in.

A single-statement probe (`/spike/write-one`, one document + ACL + chunk
+ FTS row + job row) reported document 5, ACL 3, chunk 4, FTS 1, job 3
rows written. Its sum (16) does not reconcile with the batch totals
above, so do not budget from the probe: budget from the two batch
measurements, which are the reproducible ones.

Key correction to `docs/api-contract.md`: the contract says ingest writes
"one row in `chunks`, one row in the FTS5 index, plus one job row per
upload". D1 `rows_written` counts index entries too, not just table rows,
so the metered cost is higher: 5 rows written per chunk marginal, about
6.3 per chunk all-in including the document and ACL rows amortised over
3.9 chunks per document. The contract wording should be updated in
phase 1 to match.

### Daily write budget implication

D1 free plan: 100,000 rows written per day; the contract stops SearchMesh
at 90,000 to leave headroom. Arithmetic from the measured numbers:

- At 6.31 rows written per chunk all-in, 90,000 rows allow about 14,260
  chunks per day.
- At the marginal 5.00 rows per chunk, 90,000 rows allow 18,000 chunks
  per day.
- One 200-chunk ingest request (the contract maximum) costs about 1,260
  rows written all-in, about 1.4 percent of the 90,000 stop.

## Spike 2: CPU time of a 100-hit keyword search

### Measured: wall time

Method: spike Worker endpoint `/spike/search?q=<query>&limit=100` runs
one FTS5 query (`MATCH ? ORDER BY bm25(chunks_fts) LIMIT 100`) against the
seeded local D1 (390 chunks) and returns `query_wall_ms` measured with
`performance.now()` around the `await`ed D1 call, plus D1 `meta.rows_read`.
Local `wrangler dev`, 2026-11-30.

Query `account`, limit 100, 100 hits, 996 rows read, 10 runs:
5, 3, 3, 2, 3, 3, 3, 2, 2, 3 ms. Median 3 ms, range 2 to 5 ms.
Serialisation of the 5-result sample body reported 0 ms (rounded, from
the `x-spike-serialise-ms` header). End-to-end `curl` total time for the
same request, 5 runs: 19.0, 17.9, 19.3, 18.6, 17.4 ms, including
localhost HTTP overhead.

Other queries, 3 runs each: `refund` (60 hits, 240 rows read) 2, 2, 3 ms;
`the` (100 hits, 912 rows read) 3, 2, 2 ms; `password` (78 hits, 312 rows
read) 2, 2, 2 ms. Cross-check in-process with SQLite 3.45.1 on the same
corpus: a 100-hit `account` query took 0.4 to 0.5 ms over 5 runs, so the
2 to 5 ms Worker wall time is dominated by the local D1 round trip, not
by the FTS5 scan itself. Note the `refund` hit count grew from 38 to 60
during the session because probe chunks inserted by spike 1 also contain
the word "refund"; the timing is unaffected.

### NOT measured: isolate CPU time

Isolate CPU time could not be obtained. Local workerd / miniflare
exposes no isolate CPU counter, and there is no deployed Worker, so
Cloudflare GraphQL analytics has no data for SearchMesh. The GraphQL
endpoint itself was reachable with the token (a malformed test query
returned a GraphQL parse error, proving the endpoint answers), but
there is no worker to query. What it would take: deploy the Worker, run
real searches against it, then query GraphQL
`workersInvocationsAdaptive` for CPU time per request.

### Wall time vs CPU time, and the 10 ms limit

Wall time and CPU time are different things here, and the distinction
matters. A D1 query is a subrequest: while the isolate awaits the D1
response it is suspended and burns no isolate CPU. The isolate CPU of a
search is therefore mostly request parsing, building the SQL, and
serialising the results, which is a fraction of the 2 to 5 ms wall time.
Even if the entire 5 ms worst observed wall time were CPU, it would sit
under the 10 ms CPU per request free-plan limit, but that is an upper
bound, not a measurement. The honest statement is: wall time is 2 to 5
ms locally, CPU time is unmeasured and expected to be well under that,
and it must be confirmed on a deployed Worker before phase 1 treats the
search path as safe against the 10 ms limit.

## Spike 3: Queue consumer CPU on the free plan for a small batch

### Measured: wall time per batch

Method: spike Worker queue consumer (`queue()` in
`apps/api/src/spike/worker.ts`) receives a batch, inserts one chunk row
plus one FTS row per message with D1 batch, and records wall time and
`rows_written` in a `spike_stats` table. Enqueue via
`/spike/enqueue?n=10`. Local `wrangler dev` queue, 2026-11-30.

Three batches of 10 small ingest messages (each message about 60 bytes
of chunk text plus ids):

| Batch | Messages | Statements | Rows written | Wall time |
| --- | --- | --- | --- | --- |
| 1 | 10 | 30 | 55 | 15 ms |
| 2 | 10 | 30 | 50 | 17 ms |
| 3 | 10 | 30 | 50 | 14 ms |

That is 14 to 17 ms per 10-message batch, 1.4 to 1.7 ms per message of
wall time. Batch 1 wrote 5 extra rows because it also inserted the
shared document row; batches 2 and 3 wrote exactly 50 rows, 5 per chunk,
matching spike 1. Enqueueing 10 messages took 9 ms wall time. Local
delivery was immediate in all three runs; no retries occurred.

CPU time for the consumer was not measured, for the same reason as spike
2: local workerd exposes no isolate CPU counter. The consumer does almost
no compute (build 3 prepared statements per message, one D1 batch), so
its CPU is expected to be a small fraction of the 14 to 17 ms wall time,
which is again dominated by awaiting D1. Confirm on a deployed Worker
with GraphQL, as in spike 2.

### Free-plan queue limits (documented, checked 2026-11-30)

Source: Cloudflare Queues pricing and limits docs, pages updated
2026-10-30.

- Standard operations: 10,000 per day included on Workers Free.
- One operation is counted per 64 KB written, read, or deleted, per
  message, not per batch. A delivered message normally costs 3 operations
  (1 write, 1 read, 1 delete), so the free allowance covers about 3,333
  delivered messages per day. Each retry adds a read operation per
  message.
- Message retention on Free: 24 hours, non-configurable. Paid default is
  4 days, configurable up to 14 days.
- Maximum consumer batch size: 100 messages. Maximum messages per
  `sendBatch` call: 100. Maximum message size: 128 KB.
- Consumer wall clock limit: 15 minutes per invocation. Consumer CPU
  limit: 30 seconds by default, configurable to 5 minutes via
  `limits.cpu_ms` in wrangler config. The shipped `wrangler.toml` sets
  `max_batch_size = 10`.

### What the batch size implies

Raising `max_batch_size` from 10 to the 100 maximum would cut consumer
invocations tenfold, but it would not change the operations bill, because
operations are counted per message, not per batch. The binding
constraint on the free plan is operations: about 3,333 ingest messages
per day through the queue, which at 5 rows written per chunk is about
16,665 D1 rows written per day, well under the 90,000 D1 write stop.
So Queues operations, not D1 writes, cap queue-based ingest at roughly
3,333 chunks per day on the free plan. Small uploads under 50 chunks are
processed synchronously per the contract and do not consume queue
operations at all. Note the contract's "messages expire after 24h"
matches the Free retention above; the 14-day retention in the limits
docs applies to Paid only.

## Spike 4: Whether Vectorize metadata filters change query billing

### Documented billing (checked 2026-11-30)

Source: Cloudflare Vectorize pricing docs, page updated 2026-10-30.
Billing is by two metrics only:

- Queried vector dimensions: `(queried vectors + stored vectors) x
  dimensions x ($0.01 / 1,000,000)`.
- Stored vector dimensions: `stored vectors x dimensions x ($0.05 /
  100,000,000)`.

Free plan: 30 million queried dimensions per month, 5 million stored
dimensions. No charge for CPU, memory, index hours, or number of
indexes. There is no filter term anywhere in the formula. The docs also
state that a metadata filter is applied first and topK is taken from the
filtered set.

### Empirical test

Method: Cloudflare API via the registered connector helper, 2026-11-30.
Index `searchmesh-spike` created 2026-11-30 16:02:09 UTC, 384 dimensions,
cosine metric. Metadata index on string property `workspace_id` created
the same day (mutation id `e1ec6e15-790e-4b05-b124-f28bfc5cc524`); it took
about 3 minutes to appear in the metadata index list, so metadata index
creation is eventually consistent. 100 random 384-d unit vectors were
inserted: 50 with metadata `workspace_id: ws-a` clustered near centroid
A (`vec-a-00` to `vec-a-49`), 50 with `workspace_id: ws-b` near centroid
B (`vec-b-00` to `vec-b-49`). No embeddings model was used; random
vectors are sufficient because the question is about filtering and
billing, not retrieval quality. Query vector was near centroid A.

Two insert attempts are recorded honestly because the first one failed
silently. Attempt 1: REST insert with a JSON body
`{"vectors": [...]}` in 10 batches of 10. Each call returned
`success: true` with a mutation id, but the index info endpoint still
reported `vectorCount: 0` after more than 6 minutes. Attempt 2: the same
100 vectors as NDJSON, one multipart POST with the `vectors` field
(mutation id `aebad003-5782-45fe-a0ce-28d327ae7302`). After that, the info
endpoint reported `vectorCount: 100`. The REST insert endpoint takes an
NDJSON file, not a JSON vectors array; the JSON form is silently
accepted and inserts nothing. (The info endpoint's
`processedUpToMutation` later pointed at a mutation from attempt 1, so
it is possible attempt 1 was processed very late rather than discarded;
either way, NDJSON is the documented and working form.)

Queries, topK 10, run after `vectorCount` reached 100:

| Query | Count | Result |
| --- | --- | --- |
| Unfiltered | 10 | All 10 `vec-a-*`, top score 0.3001 (`vec-a-47`) |
| Filter `workspace_id = ws-a` | 10 | Identical 10 `vec-a-*`, same scores and order |
| Filter `workspace_id = ws-b` | 10 | All 10 `vec-b-*`, top score 0.1382 (`vec-b-11`) |

Filtering works exactly as documented: the ws-b filter returns only
ws-b vectors even though the query vector is near centroid A, and the
ws-a filter returns exactly the unfiltered top 10.

### Does the filter change billing?

No, as far as anything observable shows. The query API response
contains only `count` and `matches`; there is no queried-dimensions
field, no per-query usage field, and no billing field. The index info
endpoint likewise reports only dimensions, vector count, and processing
watermarks. So neither the dashboard API surface used here nor the
query response exposes per-query queried dimensions, and the documented
billing formula has no filter term. Conclusion: a metadata filter
changes which vectors are returned, not what the query costs. One query
against this test index costs (1 query + 100 stored vectors) x 384 =
38,784 queried dimensions by the formula, filtered or not.

Arithmetic from the formula (labelled, not measured): the stored-vector
term dominates at small scale. At 384 dimensions, the 30M monthly free
queried-dimension allowance covers about 773 queries per month against
a 100-vector index (30,000,000 / 38,784), but only about 8 queries per
month against a 10,000-vector index (30,000,000 / 3,840,384). Phase 2
must budget Vectorize queries against stored-vector count, not just
against query count, and must re-check this formula before launch
because it is the single largest free-plan cost driver in the design.

### Cloud resource created (delete later)

- Vectorize index `searchmesh-spike`, 384-d, cosine, 100 vectors,
  38,400 stored dimensions, 1 metadata index (`workspace_id`, string).
  Created 2026-11-30, inside free-plan limits (5M stored dimensions).
  Delete with the API or dashboard when phase 0 is closed; nothing else
  in the account references it.

## Open items and corrections for phase 1

1. `docs/api-contract.md` understates D1 rows written per chunk (says 1
   chunk row + 1 FTS row; measured 5 marginal, about 6.3 all-in). Update
   the contract wording and the ingest budget guard to the measured
   numbers.
2. Isolate CPU time for search (spike 2) and for the queue consumer
   (spike 3) is unmeasured. It needs a deployed Worker plus GraphQL
   `workersInvocationsAdaptive` CPU data. Do not claim the 10 ms limit
   is satisfied until that is measured.
3. Vectorize insert must use NDJSON multipart, not a JSON vectors array.
   Any phase 2 ingest code that inserts via the REST API must use the
   NDJSON form.
4. Delete the `searchmesh-spike` Vectorize index when phase 0 is closed.
5. The queue operations cap (about 3,333 messages per day free) binds
   queue ingest before the D1 write cap does. Phase 1 ingest sizing
   should use 3,333 chunks per day via queue as the free-plan ceiling,
   with synchronous processing for small uploads as the relief valve.
