-- SearchMesh D1 schema, migration 0001.
-- Every table carries workspace_id from day one. Every query filters on it.
-- Keyword search uses FTS5 with an external-content table: the FTS index
-- holds the token data, the chunks table holds the text. One FTS row per
-- chunk, no duplicated text storage.

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collections_workspace ON collections(workspace_id);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  collection_id TEXT NOT NULL REFERENCES collections(id),
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_workspace ON documents(workspace_id);
CREATE INDEX IF NOT EXISTS idx_documents_collection ON documents(collection_id);
CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(workspace_id, content_hash);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  document_id TEXT NOT NULL REFERENCES documents(id),
  collection_id TEXT NOT NULL REFERENCES collections(id),
  ord INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_workspace ON chunks(workspace_id);
CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);

-- FTS5 external-content index over chunks.text. The FTS table stores tokens
-- only; text lives in chunks. Deletes and updates must delete the FTS row
-- explicitly (no triggers on external-content tables).
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text,
  content='chunks',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  collection_id TEXT NOT NULL REFERENCES collections(id),
  status TEXT NOT NULL DEFAULT 'queued',
  total_chunks INTEGER NOT NULL DEFAULT 0,
  done_chunks INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_workspace ON jobs(workspace_id, created_at DESC);

-- Document ACLs: who may read a document. Empty means workspace members only.
-- Phase 1 writes one row per document (owner read). Phase 3 enforces it.
CREATE TABLE IF NOT EXISTS document_acls (
  document_id TEXT NOT NULL REFERENCES documents(id),
  workspace_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  permission TEXT NOT NULL DEFAULT 'read',
  PRIMARY KEY (document_id, principal)
);
CREATE INDEX IF NOT EXISTS idx_acls_document ON document_acls(document_id);

-- Audit log: one row per mutating action and per signed-in search.
-- Sample workspace searches are not logged.
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_log(workspace_id, created_at DESC);

-- Users and memberships. OAuth only, no passwords.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  name TEXT,
  email TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (workspace_id, user_id)
);

-- Crawler frontier (phase 4). Created now so the table exists; unused until
-- phase 4. Queue messages expire after 24h, so the frontier is the source of
-- truth and a daily Cron refills the queue from it.
CREATE TABLE IF NOT EXISTS crawl_frontier (
  url TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  depth INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  last_crawled_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_frontier_status ON crawl_frontier(workspace_id, status);
