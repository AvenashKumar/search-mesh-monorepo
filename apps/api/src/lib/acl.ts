// Per-document access control (ACLs), phase 3.
//
// A document's allow-list lives in document_acls, one row per principal
// that may read it. A principal is either:
//   "workspace"          every member of the document's workspace, or
//   "user:<user id>"     one specific signed-in user.
// Ingest writes one row per document: the uploader's user principal, or
// "workspace" when there is no uploader (the seeded sample documents).
// The workspace owner can add principals with PUT .../acl.
//
// Enforcement happens in the database query itself, not only in
// application code after fetching rows: every read query carries an
// EXISTS check on document_acls (see ACL_EXISTS_SQL below), so a bug in
// one layer cannot leak rows. A document with no ACL row for the caller
// is never returned and never counted: the keyword count query carries
// the same check, so a search that matches only documents the caller
// cannot read reports total 0, not a count of hidden documents.
//
// The sample workspace is public. Its documents carry the "workspace"
// principal, so the same check admits anonymous visitors there without
// a special case in the SQL.

import { notFound } from "./errors";
import {
  nowMs,
  type DocumentRow,
  type UserRow,
  type WorkspaceRow,
} from "./db";

export const WORKSPACE_PRINCIPAL = "workspace";

/** The ACL principal for a caller, or a value that matches no real user. */
export function aclPrincipalFor(userId: string | null): string {
  return userId ? `user:${userId}` : "user:anonymous";
}

/** A principal string is valid if it is "workspace" or "user:<id>". */
export function isValidPrincipal(value: unknown): value is string {
  // "user:anonymous" is the principal aclPrincipalFor hands a caller with
  // no session, so it must never be grantable: the workspace check happens
  // to block signed-out readers today, and an allow-list should not depend
  // on another layer staying that way.
  return (
    typeof value === "string" &&
    value !== "user:anonymous" &&
    value !== "user:system" &&
    (value === WORKSPACE_PRINCIPAL || /^user:[A-Za-z0-9_-]{1,64}$/.test(value))
  );
}

/**
 * The ACL check, as a SQL fragment. The caller binds the caller's
 * principal as the one "?" in it. The table alias in the fragment must
 * be the chunk alias "c" (search) or the document alias "d" (document
 * fetch): both carry document_id and workspace_id.
 */
export function aclExistsSql(tableAlias: "c" | "d"): string {
  const docCol = tableAlias === "c" ? "c.document_id" : "d.id";
  const wsCol = `${tableAlias}.workspace_id`;
  return `EXISTS (SELECT 1 FROM document_acls a WHERE a.document_id = ${docCol} AND a.workspace_id = ${wsCol} AND a.principal IN (?, 'workspace'))`;
}

/** Does this caller have read access to this document, per D1 alone? */
export async function canReadDocument(
  db: D1Database,
  workspaceId: string,
  documentId: string,
  userId: string | null,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT d.id FROM documents d WHERE d.id = ? AND d.workspace_id = ? AND ${aclExistsSql("d")}`,
    )
    .bind(documentId, workspaceId, aclPrincipalFor(userId))
    .first<{ id: string }>();
  return row !== null;
}

/** Fetch one document the caller may read, or null. ACL-checked in D1. */
export async function getReadableDocument(
  db: D1Database,
  workspaceId: string,
  documentId: string,
  userId: string | null,
): Promise<DocumentRow | null> {
  return db
    .prepare(
      `SELECT id, workspace_id, collection_id, title, source, content_hash, created_at
       FROM documents d WHERE d.id = ? AND d.workspace_id = ? AND ${aclExistsSql("d")}`,
    )
    .bind(documentId, workspaceId, aclPrincipalFor(userId))
    .first<DocumentRow>();
}

/** List the documents this caller may read, newest first, limit 50. */
export async function listReadableDocuments(
  db: D1Database,
  workspaceId: string,
  userId: string | null,
): Promise<DocumentRow[]> {
  const result = await db
    .prepare(
      `SELECT id, workspace_id, collection_id, title, source, content_hash, created_at
       FROM documents d WHERE d.workspace_id = ? AND ${aclExistsSql("d")}
       ORDER BY d.created_at DESC LIMIT 50`,
    )
    .bind(workspaceId, aclPrincipalFor(userId))
    .all<DocumentRow>();
  return result.results ?? [];
}

/** Fetch one document in a workspace, workspace-filtered only, no ACL
 * check. For ACL management only: the workspace owner must be able to
 * see and change the allow-list of a document they are not on. Never
 * use this to return document content to a caller. */
export async function getDocumentInWorkspace(
  db: D1Database,
  workspaceId: string,
  documentId: string,
): Promise<DocumentRow | null> {
  return db
    .prepare(
      `SELECT id, workspace_id, collection_id, title, source, content_hash, created_at
       FROM documents WHERE id = ? AND workspace_id = ?`,
    )
    .bind(documentId, workspaceId)
    .first<DocumentRow>();
}

/** Chunks of one document, workspace-filtered. Call only after the ACL check. */
export async function getDocumentChunks(
  db: D1Database,
  workspaceId: string,
  documentId: string,
): Promise<{ id: string; ord: number; text: string }[]> {
  const result = await db
    .prepare(
      `SELECT id, ord, text FROM chunks
       WHERE workspace_id = ? AND document_id = ? ORDER BY ord ASC`,
    )
    .bind(workspaceId, documentId)
    .all<{ id: string; ord: number; text: string }>();
  return result.results ?? [];
}

/** The principals on a document's allow-list, sorted. */
export async function getDocumentAclPrincipals(
  db: D1Database,
  workspaceId: string,
  documentId: string,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT principal FROM document_acls
       WHERE document_id = ? AND workspace_id = ? ORDER BY principal ASC`,
    )
    .bind(documentId, workspaceId)
    .all<{ principal: string }>();
  return (result.results ?? []).map((r) => r.principal);
}

/**
 * Replace a document's allow-list. The workspace owner always keeps
 * access: their user principal is added even if it is not in the given
 * list. Returns the full principal set after the change, sorted.
 */
export async function setDocumentAcl(
  db: D1Database,
  workspaceId: string,
  documentId: string,
  ownerUserId: string,
  principals: string[],
): Promise<string[]> {
  const finalSet = new Set<string>([`user:${ownerUserId}`, ...principals]);
  const now = nowMs();
  await db
    .prepare("DELETE FROM document_acls WHERE document_id = ? AND workspace_id = ?")
    .bind(documentId, workspaceId)
    .run();
  for (const principal of finalSet) {
    await db
      .prepare(
        "INSERT INTO document_acls (document_id, workspace_id, principal, permission, created_at) VALUES (?, ?, ?, 'read', ?)",
      )
      .bind(documentId, workspaceId, principal, now)
      .run();
  }
  return [...finalSet].sort();
}

/**
 * ACL management is workspace-owner only. Anyone else gets a 404, never
 * a 403, so the API never reveals that the document exists.
 */
export function requireDocumentAclOwner(
  workspace: WorkspaceRow,
  user: UserRow | null,
): UserRow {
  if (!user || workspace.owner_user_id !== user.id) {
    throw notFound("Document not found");
  }
  return user;
}

/** The workspace owner, or a 404 for anyone else. Shared by ACL and audit reads. */
export function requireWorkspaceOwner(
  workspace: WorkspaceRow,
  user: UserRow | null,
): UserRow {
  if (!user || workspace.owner_user_id !== user.id) {
    throw notFound("Workspace not found");
  }
  return user;
}

export function publicDocument(row: DocumentRow): Record<string, unknown> {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    collection_id: row.collection_id,
    title: row.title,
    source: row.source,
    created_at: row.created_at,
  };
}
