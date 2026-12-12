// Collection reads shared by the web API and the MCP server.
// Every query filters on workspace_id, so a caller scoped to one workspace
// can never list another workspace's collections.

import type { Env } from "../env";
import type { CollectionRow } from "./db";

export function publicCollection(row: CollectionRow): CollectionRow {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    created_at: row.created_at,
  };
}

export async function listCollections(
  env: Env,
  workspaceId: string,
): Promise<CollectionRow[]> {
  const result = await env.DB.prepare(
    "SELECT id, workspace_id, name, created_at FROM collections WHERE workspace_id = ? ORDER BY created_at ASC",
  )
    .bind(workspaceId)
    .all<CollectionRow>();
  return (result.results ?? []).map(publicCollection);
}
