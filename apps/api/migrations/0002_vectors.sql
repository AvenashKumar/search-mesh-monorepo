-- SearchMesh D1 schema, migration 0002 (phase 2).
-- Track which chunks have a Vectorize embedding, so ingest and search can
-- backfill chunks that were inserted before embeddings existed, including
-- the sample corpus seeded in phase 1. The deploy workflow applies this
-- migration before deploying the Worker, so live D1 gets the column first.

ALTER TABLE chunks ADD COLUMN embedded INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_chunks_unembedded ON chunks(workspace_id, embedded);
