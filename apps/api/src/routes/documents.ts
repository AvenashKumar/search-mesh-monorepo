// Document routes, phase 3.
//   GET /api/workspaces/:id/documents
//   GET /api/workspaces/:id/documents/:documentId
//   GET /api/workspaces/:id/documents/:documentId/acl
//   PUT /api/workspaces/:id/documents/:documentId/acl
// Every read is ACL-checked in the D1 query itself (see lib/acl.ts): a
// document with no allow-list row for the caller is never returned and
// never counted, and a denied fetch returns 404, never 403, so the API
// never reveals that a hidden document exists. A denied fetch is written
// to the audit log. ACL changes are workspace-owner only.

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest, notFound } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireWorkspaceRead } from "../lib/access";
import { logAudit } from "../lib/audit";
import {
  getDocumentAclPrincipals,
  getDocumentChunks,
  getDocumentInWorkspace,
  getReadableDocument,
  isValidPrincipal,
  listReadableDocuments,
  publicDocument,
  requireDocumentAclOwner,
  requireWorkspaceOwner,
  setDocumentAcl,
} from "../lib/acl";

const documents = new Hono<{ Bindings: Env }>();

documents.get("/api/workspaces/:id/documents", async (c) => {
  const workspaceId = c.req.param("id");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const rows = await listReadableDocuments(c.env.DB, workspaceId, user?.id ?? null);
  return c.json({ documents: rows.map(publicDocument) });
});

documents.get("/api/workspaces/:id/documents/:documentId", async (c) => {
  const workspaceId = c.req.param("id");
  const documentId = c.req.param("documentId");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  await requireWorkspaceRead(c.env, workspaceId, user);
  const doc = await getReadableDocument(c.env.DB, workspaceId, documentId, user?.id ?? null);
  if (!doc) {
    await logAudit(c.env, workspaceId, user?.id ?? null, "read.denied", documentId, null);
    throw notFound("Document not found");
  }
  const chunks = await getDocumentChunks(c.env.DB, workspaceId, documentId);
  return c.json({
    document: publicDocument(doc),
    chunks: chunks.map((ch) => ({ id: ch.id, ord: ch.ord, text: ch.text })),
  });
});

documents.get("/api/workspaces/:id/documents/:documentId/acl", async (c) => {
  const workspaceId = c.req.param("id");
  const documentId = c.req.param("documentId");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  const ws = await requireWorkspaceRead(c.env, workspaceId, user);
  requireDocumentAclOwner(ws, user);
  const doc = await getDocumentInWorkspace(c.env.DB, workspaceId, documentId);
  if (!doc) {
    await logAudit(c.env, workspaceId, user?.id ?? null, "acl.access_denied", documentId, null);
    throw notFound("Document not found");
  }
  const principals = await getDocumentAclPrincipals(c.env.DB, workspaceId, documentId);
  return c.json({ document_id: documentId, principals });
});

documents.put("/api/workspaces/:id/documents/:documentId/acl", async (c) => {
  const workspaceId = c.req.param("id");
  const documentId = c.req.param("documentId");
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  const ws = await requireWorkspaceRead(c.env, workspaceId, user);
  requireDocumentAclOwner(ws, user);
  const doc = await getDocumentInWorkspace(c.env.DB, workspaceId, documentId);
  if (!doc) {
    await logAudit(c.env, workspaceId, user?.id ?? null, "acl.access_denied", documentId, null);
    throw notFound("Document not found");
  }
  const body = (await c.req.json().catch(() => null)) as { principals?: unknown } | null;
  if (!body || !Array.isArray(body.principals)) {
    throw badRequest("validation_error", "principals must be an array");
  }
  for (const principal of body.principals) {
    if (!isValidPrincipal(principal)) {
      throw badRequest(
        "validation_error",
        'Each principal must be "workspace" or "user:<user id>"',
      );
    }
  }
  if (body.principals.length > 100) {
    throw badRequest("validation_error", "At most 100 principals per document");
  }
  const principals = await setDocumentAcl(
    c.env.DB,
    workspaceId,
    documentId,
    ws.owner_user_id,
    [...new Set(body.principals as string[])],
  );
  await logAudit(
    c.env,
    workspaceId,
    user?.id ?? null,
    "acl.change",
    documentId,
    principals.join(","),
  );
  return c.json({ document_id: documentId, principals });
});

export default documents;
