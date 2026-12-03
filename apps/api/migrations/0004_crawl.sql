-- SearchMesh D1 schema, migration 0004 (phase 4: crawler).
-- Crawl sites track one crawl run (a seed URL plus its limits). The
-- frontier is the source of truth for what still needs fetching: queue
-- messages expire after 24h on the Free plan, so a daily Cron refills the
-- queue from the frontier.
--
-- The frontier table was created in migration 0001 keyed by url alone.
-- That key is wrong for more than one workspace crawling the same URL, so
-- it is rebuilt here keyed by (workspace_id, url). The table was unused
-- until phase 4, so no rows are lost.

DROP TABLE IF EXISTS crawl_frontier;

CREATE TABLE IF NOT EXISTS crawl_sites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  collection_id TEXT NOT NULL REFERENCES collections(id),
  seed_url TEXT NOT NULL,
  max_depth INTEGER NOT NULL DEFAULT 3,
  max_pages INTEGER NOT NULL DEFAULT 100,
  respect_robots INTEGER NOT NULL DEFAULT 1,
  use_browser_rendering INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  pages_crawled INTEGER NOT NULL DEFAULT 0,
  pages_queued INTEGER NOT NULL DEFAULT 0,
  pages_skipped INTEGER NOT NULL DEFAULT 0,
  pages_failed INTEGER NOT NULL DEFAULT 0,
  robots_txt TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crawl_sites_workspace ON crawl_sites(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS crawl_frontier (
  workspace_id TEXT NOT NULL,
  url TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES crawl_sites(id),
  collection_id TEXT NOT NULL REFERENCES collections(id),
  status TEXT NOT NULL DEFAULT 'pending',
  depth INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  last_crawled_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, site_id, url)
);
CREATE INDEX IF NOT EXISTS idx_frontier_status ON crawl_frontier(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_frontier_site ON crawl_frontier(site_id, status);
