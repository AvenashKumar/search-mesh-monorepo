// Workspace access control.
// The sample workspace ("sample") is public for reads. Everything else
// needs a signed-in member. Reads of a workspace the caller cannot access
// return 404, never 403, so the API never reveals that hidden results exist.

import type { Env } from "../env";
import { ApiError, forbidden, notFound, unauthorized } from "./errors";
import { getWorkspace, isMember, type UserRow, type WorkspaceRow } from "./db";
import { logAudit } from "./audit";

export const SAMPLE_WORKSPACE_ID = "sample";

export async function loadWorkspaceOr404(
  env: Env,
  workspaceId: string,
): Promise<WorkspaceRow> {
  const ws = await getWorkspace(env.DB, workspaceId);
  if (!ws) throw notFound("Workspace not found");
  return ws;
}

/** Read access: sample is public, other workspaces need membership. */
export async function requireWorkspaceRead(
  env: Env,
  workspaceId: string,
  user: UserRow | null,
): Promise<WorkspaceRow> {
  const ws = await loadWorkspaceOr404(env, workspaceId);
  if (workspaceId === SAMPLE_WORKSPACE_ID) return ws;
  if (!user) {
    await logAudit(env, workspaceId, null, "workspace.access_denied", workspaceId, "signed-out read");
    throw unauthorized();
  }
  if (!(await isMember(env.DB, workspaceId, user.id))) {
    await logAudit(env, workspaceId, user.id, "workspace.access_denied", workspaceId, null);
    throw notFound("Workspace not found");
  }
  return ws;
}

/**
 * Write access: sample is read-only for everyone; other workspaces need
 * membership. Returns the workspace.
 */
export async function requireWorkspaceWrite(
  env: Env,
  workspaceId: string,
  user: UserRow | null,
): Promise<WorkspaceRow> {
  const ws = await loadWorkspaceOr404(env, workspaceId);
  if (workspaceId === SAMPLE_WORKSPACE_ID) {
    throw new ApiError(403, "sample_read_only", "The sample workspace is read-only");
  }
  if (!user) throw unauthorized();
  if (!(await isMember(env.DB, workspaceId, user.id))) {
    throw notFound("Workspace not found");
  }
  return ws;
}

export function requireAuth(user: UserRow | null): UserRow {
  if (!user) throw unauthorized();
  return user;
}

export function assertNotSampleWrite(workspaceId: string): void {
  if (workspaceId === SAMPLE_WORKSPACE_ID) {
    throw forbidden("The sample workspace is read-only");
  }
}
