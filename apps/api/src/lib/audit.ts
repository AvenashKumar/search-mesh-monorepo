// Audit log, phase 3.
//
// Security-relevant events are recorded in the D1 audit_log table with
// actor, action, target, and timestamp. Events logged:
//   workspace.create       a workspace is created (already in phase 1)
//   workspace.access_denied a non-member, or a signed-out visitor, tried
//                          to read a workspace that is not public
//   read.denied            a workspace member asked for a document whose
//                          allow-list does not include them (or a
//                          document id that does not exist; the two are
//                          logged the same way so the log never reveals
//                          which one it was)
//   acl.change             the workspace owner changed a document's
//                          allow-list
//   acl.access_denied      a non-owner tried to read or change an ACL
//   auth.signin            a user signed in with Google (stored under
//                          the pseudo-workspace "auth", since a sign-in
//                          belongs to the account, not to one workspace)
//   search                 a signed-in search (phase 1 behaviour, kept)
//   api_token.create       an MCP API token was created (phase 6)
//   api_token.revoke       an MCP API token was revoked (phase 6)
//   mcp.tool_call          one MCP tool call, success or error (phase 6)
// Deliberately NOT logged: every successful web read. Logging each search
// result or document fetch would burn the D1 write budget on ordinary
// traffic; the denied attempts are the security signal. MCP tool calls
// are logged because an assistant acting with a token is traffic the
// workspace owner needs to be able to review.
//
// Budget guard: every audit write first checks the d1_writes budget
// (one row) and skips the write when the day's budget is exhausted, so
// the audit log can never push SearchMesh past its 90,000 writes per
// day stop point. Audit is best effort throughout: a logging failure
// never breaks the request it logs.

import type { Env } from "../env";
import { checkBudget, recordUsage } from "./budget";
import { insertAudit } from "./db";

export interface AuditRow {
  id: string;
  workspace_id: string;
  user_id: string | null;
  action: string;
  target_id: string | null;
  detail: string | null;
  created_at: number;
}

/** Account-level audit rows (sign-ins) live under this workspace id. */
export const AUTH_AUDIT_WORKSPACE_ID = "auth";

/**
 * Log one audit event, guarded by the d1_writes budget. Never throws.
 */
export async function logAudit(
  env: Env,
  workspaceId: string,
  userId: string | null,
  action: string,
  targetId: string | null,
  detail: string | null,
): Promise<void> {
  try {
    const { allowed } = await checkBudget(env, workspaceId, "d1_writes", 1);
    if (!allowed) return;
    await insertAudit(env.DB, workspaceId, userId, action, targetId, detail);
    // Count the row. Checking without recording meant the check never
    // tripped on audit traffic itself, and denied-read entries are
    // exactly the kind of write a caller can generate on demand.
    await recordUsage(env, workspaceId, "d1_writes", 1);
  } catch {
    // Audit is best effort by design.
  }
}

/** Audit entries for one workspace, newest first. Owner-only callers. */
export async function listAuditEntries(
  db: D1Database,
  workspaceId: string,
  limit: number,
): Promise<AuditRow[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const result = await db
    .prepare(
      `SELECT id, workspace_id, user_id, action, target_id, detail, created_at
       FROM audit_log WHERE workspace_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(workspaceId, safeLimit)
    .all<AuditRow>();
  return result.results ?? [];
}
