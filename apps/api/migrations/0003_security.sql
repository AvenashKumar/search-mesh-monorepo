-- SearchMesh D1 schema, migration 0003 (phase 3, security).
-- No new tables: document_acls and audit_log already exist from
-- migration 0001. This migration adds the indexes the phase 3
-- enforcement queries need, so the ACL check in the database query
-- itself stays fast, plus a timestamp on ACL rows so an audit entry
-- can say when an allow-list changed. The deploy workflow applies
-- this migration before deploying the Worker, so live D1 gets it first.

CREATE INDEX IF NOT EXISTS idx_acls_workspace_principal
  ON document_acls(workspace_id, principal, document_id);
CREATE INDEX IF NOT EXISTS idx_audit_workspace_action
  ON audit_log(workspace_id, action, created_at DESC);
ALTER TABLE document_acls ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
