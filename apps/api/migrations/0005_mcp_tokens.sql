-- SearchMesh D1 schema, migration 0005 (phase 6, MCP server).
-- Personal read-only API tokens for MCP clients. A token is scoped to one
-- workspace and one user, so MCP reads run with that user's document
-- allow-list principal. Only a SHA-256 hash of the token is stored. The
-- plaintext token is shown once when it is created and can never be read
-- back from this table.

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_last4 TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mcp:read',
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_workspace_user
  ON api_tokens(workspace_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_tokens_hash
  ON api_tokens(token_hash);
