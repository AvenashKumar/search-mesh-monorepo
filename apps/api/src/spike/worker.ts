// SPIKE-ONLY Worker. Phase 0 measurement harness, NOT part of the shipped API.
// It is never referenced by apps/api/wrangler.toml or src/index.ts (which does
// not exist yet). Run it only via apps/api/spike/wrangler.toml with wrangler dev.
// Delete this whole directory when phase 0 is done. No em dash anywhere.
// No secrets, tokens, account IDs, emails, or private URLs in this file.

export interface Env {
  DB: D1Database;
  INGEST_QUEUE: Queue;
}

// Deterministic PRNG (mulberry32, seed 42) so the seed is reproducible.
function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOPICS: Array<[string, string[]]> = [
  ["payments_refund", ["refund", "payment", "chargeback", "card", "transaction", "reimburse", "billing", "purchase"]],
  ["auth_oauth", ["password", "login", "oauth", "authentication", "two-factor", "session", "token", "signin"]],
  ["shipping_tracking", ["parcel", "shipment", "delivery", "tracking", "courier", "package", "address", "dispatch"]],
  ["invoice_tax", ["invoice", "vat", "tax", "receipt", "billing address", "fiscal", "deduction", "ledger"]],
  ["api_ratelimit", ["api", "rate limit", "throttle", "quota", "endpoint", "request", "key", "429"]],
  ["account_delete", ["delete account", "close account", "erase data", "gdpr", "export data", "profile", "deactivate"]],
  ["subscription_cancel", ["subscription", "cancel plan", "renewal", "trial", "upgrade", "downgrade", "prorate", "billing cycle"]],
  ["password_reset", ["reset password", "forgot password", "recovery email", "reset link", "temporary code", "new password"]],
  ["support_ticket", ["support ticket", "helpdesk", "agent", "escalate", "response time", "sla", "priority"]],
  ["webhook_events", ["webhook", "event", "callback", "payload", "signature", "retry", "endpoint", "notification"]],
];
const FILLER = ["the", "customer", "can", "please", "note", "system", "service", "available", "contact", "within", "days", "online", "account", "page", "click", "follow", "steps", "guide", "help", "centre"];

function buildCorpus() {
  const rand = rng(42);
  const docs: Array<{ id: string; topic: string; title: string; chunks: string[] }> = [];
  for (const [topic, vocab] of TOPICS) {
    for (let i = 0; i < 10; i++) {
      const nchunks = 3 + (i % 3);
      const chunks: string[] = [];
      for (let c = 0; c < nchunks; c++) {
        const words: string[] = [];
        for (let w = 0; w < 45; w++) words.push(rand() < 0.6 ? vocab[Math.floor(rand() * vocab.length)] : FILLER[Math.floor(rand() * FILLER.length)]);
        if (c === 0) words.unshift(vocab[0], vocab[1], vocab[2]);
        chunks.push(words.join(" ") + ".");
      }
      docs.push({ id: `doc-${topic}-${i + 1}`, topic, title: `${topic.replace(/_/g, " ")} guide ${i + 1}`, chunks });
    }
  }
  return docs;
}

function esc(s: string) { return s.replace(/'/g, "''"); }

async function seed(env: Env) {
  const docs = buildCorpus();
  const stmts: D1PreparedStatement[] = [];
  stmts.push(env.DB.prepare("CREATE TABLE IF NOT EXISTS spike_stats(id INTEGER PRIMARY KEY AUTOINCREMENT, batch_size INTEGER, messages INTEGER, statements INTEGER, rows_written INTEGER, wall_ms REAL)"));
  stmts.push(env.DB.prepare("INSERT OR IGNORE INTO workspaces(id,name,owner_user_id,created_at) VALUES('ws-spike','spike','u1',1700000000)"));
  stmts.push(env.DB.prepare("INSERT OR IGNORE INTO collections(id,workspace_id,name,created_at) VALUES('col-spike','ws-spike','spike',1700000000)"));
  let chunkCount = 0;
  for (const d of docs) {
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO documents(id,workspace_id,collection_id,title,source,content_hash,created_at) VALUES('${d.id}','ws-spike','col-spike','${esc(d.title)}','manual','hash-${d.id}',1700000000)`));
    for (let j = 0; j < d.chunks.length; j++) {
      const cid = `${d.id}-c${j}`;
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO chunks(id,workspace_id,document_id,collection_id,ord,text,created_at) VALUES('${cid}','ws-spike','${d.id}','col-spike',${j},'${esc(d.chunks[j])}',1700000000)`));
      stmts.push(env.DB.prepare(`INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id='${cid}'`));
      chunkCount++;
    }
  }
  stmts.push(env.DB.prepare("INSERT OR IGNORE INTO jobs(id,workspace_id,collection_id,status,total_chunks,done_chunks,created_at,updated_at) VALUES('job-spike','ws-spike','col-spike','done',0,0,1700000000,1700000000)"));
  const t0 = performance.now();
  let rowsWritten = 0;
  let rowsRead = 0;
  // D1 batch() accepts at most 100 statements per call; use 50 for headroom.
  for (let i = 0; i < stmts.length; i += 50) {
    const results = await env.DB.batch(stmts.slice(i, i + 50));
    rowsWritten += results.reduce((n, r) => n + (r.meta?.rows_written ?? 0), 0);
    rowsRead += results.reduce((n, r) => n + (r.meta?.rows_read ?? 0), 0);
  }
  const wallMs = performance.now() - t0;
  return { docs: docs.length, chunks: chunkCount, statements: stmts.length, rows_written: rowsWritten, rows_read: rowsRead, seed_wall_ms: +wallMs.toFixed(2) };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
    if (url.pathname === "/spike/seed") {
      const r = await seed(env);
      return json({ spike: true, ...r });
    }
    if (url.pathname === "/spike/write-one") {
      // Insert exactly one document, one chunk, one FTS row, one job row,
      // each as its own statement, and report D1 meta.rows_written per step.
      const steps: Record<string, number | null> = {};
      const run = async (name: string, s: D1PreparedStatement) => {
        const r = await s.run();
        steps[name] = r.meta?.rows_written ?? null;
      };
      await run("document", env.DB.prepare("INSERT OR IGNORE INTO documents(id,workspace_id,collection_id,title,source,content_hash,created_at) VALUES('doc-one','ws-spike','col-spike','write one probe','manual','h1',1700000000)"));
      await run("acl", env.DB.prepare("INSERT OR IGNORE INTO document_acls(document_id,workspace_id,principal,permission) VALUES('doc-one','ws-spike','u1','read')"));
      await run("chunk", env.DB.prepare("INSERT OR IGNORE INTO chunks(id,workspace_id,document_id,collection_id,ord,text,created_at) VALUES('doc-one-c0','ws-spike','doc-one','col-spike',0,'refund payment probe chunk with several distinct words',1700000000)"));
      await run("fts", env.DB.prepare("INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id='doc-one-c0'"));
      await run("job", env.DB.prepare("INSERT OR IGNORE INTO jobs(id,workspace_id,collection_id,status,total_chunks,done_chunks,created_at,updated_at) VALUES('job-one','ws-spike','col-spike','done',1,1,1700000000,1700000000)"));
      return json({ spike: true, rows_written_per_step: steps, total: Object.values(steps).reduce<number>((n, v) => n + (v ?? 0), 0) });
    }
    if (url.pathname === "/spike/write-batch") {
      // Marginal cost per chunk: insert n fresh chunks (and their FTS rows)
      // for an existing document in one D1 batch, report meta.rows_written.
      const n = Math.min(50, parseInt(url.searchParams.get("n") || "10", 10) || 10);
      const base = Date.now();
      const stmts: D1PreparedStatement[] = [];
      for (let i = 0; i < n; i++) {
        const cid = `doc-one-b${base}-${i}`;
        stmts.push(env.DB.prepare("INSERT INTO chunks(id,workspace_id,document_id,collection_id,ord,text,created_at) VALUES(?1,'ws-spike','doc-one','col-spike',?2,?3,1700000000)").bind(cid, i, "refund payment probe chunk number " + i + " with several distinct words"));
        stmts.push(env.DB.prepare("INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id=?1").bind(cid));
      }
      const results = await env.DB.batch(stmts);
      const rowsWritten = results.reduce((a, r) => a + (r.meta?.rows_written ?? 0), 0);
      const perStmt = results.map((r) => r.meta?.rows_written ?? null);
      return json({ spike: true, chunks: n, statements: stmts.length, rows_written: rowsWritten, per_chunk: +(rowsWritten / n).toFixed(2), per_statement_rows_written: perStmt });
    }
    if (url.pathname === "/spike/search") {
      const q = url.searchParams.get("q") || "account";
      const limit = Math.min(100, parseInt(url.searchParams.get("limit") || "100", 10) || 100);
      const t0 = performance.now();
      const res = await env.DB.prepare(
        "SELECT c.id AS chunk_id, d.title AS title, bm25(chunks_fts) AS bm25 FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid JOIN documents d ON d.id = c.document_id WHERE chunks_fts MATCH ?1 ORDER BY bm25(chunks_fts) LIMIT ?2"
      ).bind(q, limit).all();
      const tQuery = performance.now();
      const results = (res.results ?? []) as Array<{ chunk_id: string; title: string; bm25: number }>;
      const body = JSON.stringify({ spike: true, query: q, limit, hits: results.length, rows_read: res.meta?.rows_read ?? null, query_wall_ms: +(tQuery - t0).toFixed(3), results: results.slice(0, 5) });
      const tSer = performance.now();
      return new Response(body, { headers: { "content-type": "application/json", "x-spike-query-ms": String(+(tQuery - t0).toFixed(3)), "x-spike-serialise-ms": String(+(tSer - tQuery).toFixed(3)) } });
    }
    if (url.pathname === "/spike/enqueue") {
      const n = Math.min(50, parseInt(url.searchParams.get("n") || "10", 10) || 10);
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        await env.INGEST_QUEUE.send({ chunk_id: `q-chunk-${Date.now()}-${i}`, workspace_id: "ws-spike", document_id: "doc-queue-1", collection_id: "col-spike", ord: i, text: "queue spike chunk about refund payment webhook retry " + i });
      }
      return json({ spike: true, enqueued: n, enqueue_wall_ms: +(performance.now() - t0).toFixed(2) });
    }
    if (url.pathname === "/spike/queue-stats") {
      const c = await env.DB.prepare("SELECT count(*) AS n FROM chunks WHERE id LIKE 'q-chunk-%'").first<{ n: number }>();
      const s = await env.DB.prepare("SELECT * FROM spike_stats ORDER BY id DESC LIMIT 5").all();
      return json({ spike: true, queue_chunks_inserted: c?.n ?? 0, batches: s.results ?? [] });
    }
    if (url.pathname === "/spike/stats") {
      const c = await env.DB.prepare("SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks_fts) AS fts_rows").first();
      return json({ spike: true, ...c });
    }
    if (url.pathname === "/health") return json({ ok: true, spike: true });
    return json({ error: "spike worker: unknown path " + url.pathname }, 404);
  },

  async queue(batch: MessageBatch, env: Env): Promise<void> {
    const t0 = performance.now();
    const stmts: D1PreparedStatement[] = [];
    for (const msg of batch.messages) {
      const m = msg.body as { chunk_id: string; workspace_id: string; document_id: string; collection_id: string; ord: number; text: string };
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO documents(id,workspace_id,collection_id,title,source,content_hash,created_at) VALUES(?1,?2,?3,'queue doc','manual','qh',1700000000)").bind(m.document_id, m.workspace_id, m.collection_id));
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO chunks(id,workspace_id,document_id,collection_id,ord,text,created_at) VALUES(?1,?2,?3,?4,?5,?6,1700000000)").bind(m.chunk_id, m.workspace_id, m.document_id, m.collection_id, m.ord, m.text));
      stmts.push(env.DB.prepare("INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id=?1").bind(m.chunk_id));
    }
    const results = await env.DB.batch(stmts);
    const wallMs = performance.now() - t0;
    const rowsWritten = results.reduce((n, r) => n + (r.meta?.rows_written ?? 0), 0);
    await env.DB.prepare("INSERT INTO spike_stats(batch_size, messages, statements, rows_written, wall_ms) VALUES(?1,?2,?3,?4,?5)")
      .bind(batch.messages.length, batch.messages.length, stmts.length, rowsWritten, +wallMs.toFixed(2)).run();
    for (const msg of batch.messages) msg.ack();
  },
};
