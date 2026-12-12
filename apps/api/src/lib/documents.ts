// Document reads shared by the web API and the MCP server.
// The ACL check runs inside the D1 query (see lib/acl.ts). A document the
// caller may not read and a document that does not exist both return null,
// and both are logged the same way, so no caller can tell them apart.

import type { Env } from "../env";
import { getDocumentChunks, getReadableDocument, publicDocument } from "./acl";
import { logAudit } from "./audit";

export interface ReadableDocument {
  document: Record<string, unknown>;
  chunks: { id: string; ord: number; text: string }[];
}

export async function readDocumentForCaller(
  env: Env,
  workspaceId: string,
  documentId: string,
  userId: string | null,
): Promise<ReadableDocument | null> {
  const doc = await getReadableDocument(env.DB, workspaceId, documentId, userId);
  if (!doc) {
    await logAudit(env, workspaceId, userId, "read.denied", documentId, null);
    return null;
  }
  const chunks = await getDocumentChunks(env.DB, workspaceId, documentId);
  return {
    document: publicDocument(doc),
    chunks: chunks.map((ch) => ({ id: ch.id, ord: ch.ord, text: ch.text })),
  };
}
