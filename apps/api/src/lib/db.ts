// Typed D1 helpers shared by the routes and lib modules.
// Every query in this codebase filters on workspace_id; see lib/access.ts
// and the search SQL in lib/search.ts.

export function nowMs(): number {
  return Date.now();
}

export function newId(): string {
  return crypto.randomUUID();
}

export async function sha256Hex(text: string): Promise<string> {
  const data = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(data)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface WorkspaceRow {
  id: string;
  name: string;
  owner_user_id: string;
  created_at: number;
}

export interface CollectionRow {
  id: string;
  workspace_id: string;
  name: string;
  created_at: number;
}

export interface DocumentRow {
  id: string;
  workspace_id: string;
  collection_id: string;
  title: string;
  source: string;
  content_hash: string;
  created_at: number;
}

export interface JobRow {
  id: string;
  workspace_id: string;
  collection_id: string;
  status: string;
  total_chunks: number;
  done_chunks: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface UserRow {
  id: string;
  provider: string;
  provider_user_id: string;
  name: string | null;
  email: string | null;
  created_at: number;
}

export async function getWorkspace(
  db: D1Database,
  id: string,
): Promise<WorkspaceRow | null> {
  return db
    .prepare("SELECT id, name, owner_user_id, created_at FROM workspaces WHERE id = ?")
    .bind(id)
    .first<WorkspaceRow>();
}

export async function getCollection(
  db: D1Database,
  workspaceId: string,
  collectionId: string,
): Promise<CollectionRow | null> {
  return db
    .prepare(
      "SELECT id, workspace_id, name, created_at FROM collections WHERE id = ? AND workspace_id = ?",
    )
    .bind(collectionId, workspaceId)
    .first<CollectionRow>();
}

export async function isMember(
  db: D1Database,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const ws = await getWorkspace(db, workspaceId);
  if (ws && ws.owner_user_id === userId) return true;
  const row = await db
    .prepare(
      "SELECT 1 AS found FROM memberships WHERE workspace_id = ? AND user_id = ?",
    )
    .bind(workspaceId, userId)
    .first<{ found: number }>();
  return row !== null;
}

export async function listUserWorkspaces(
  db: D1Database,
  userId: string,
): Promise<WorkspaceRow[]> {
  const result = await db
    .prepare(
      `SELECT w.id, w.name, w.owner_user_id, w.created_at FROM workspaces w
       LEFT JOIN memberships m ON m.workspace_id = w.id AND m.user_id = ?
       WHERE w.owner_user_id = ? OR m.user_id IS NOT NULL
       ORDER BY w.created_at ASC`,
    )
    .bind(userId, userId)
    .all<WorkspaceRow>();
  return result.results ?? [];
}

/** Best-effort audit insert. Audit must never break the request it logs. */
export async function insertAudit(
  db: D1Database,
  workspaceId: string,
  userId: string | null,
  action: string,
  targetId: string | null,
  detail: string | null,
): Promise<void> {
  try {
    await db
      .prepare(
        "INSERT INTO audit_log (id, workspace_id, user_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(newId(), workspaceId, userId, action, targetId, detail, nowMs())
      .run();
  } catch {
    // Audit is best effort by design.
  }
}

/**
 * Run prepared statements in groups so a large ingest never exceeds the
 * D1 batch size in one call.
 */
export async function runBatched(
  db: D1Database,
  statements: D1PreparedStatement[],
  groupSize = 40,
): Promise<void> {
  for (let i = 0; i < statements.length; i += groupSize) {
    const group = statements.slice(i, i + groupSize);
    if (group.length > 0) {
      await db.batch(group);
    }
  }
}
