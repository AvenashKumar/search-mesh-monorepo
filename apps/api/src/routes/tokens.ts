// MCP API token routes, phase 6.
//   POST   /api/workspaces/:id/tokens
//   GET    /api/workspaces/:id/tokens
//   DELETE /api/workspaces/:id/tokens/:tokenId
// Tokens are personal: a signed-in workspace member creates, lists, and
// revokes only their own tokens. The plaintext is returned once by POST
// and is never stored or returned again.

import { Hono } from "hono";
import type { Env } from "../env";
import { badRequest, notFound } from "../lib/errors";
import { getSessionUser } from "../lib/auth";
import { requireAuth, requireWorkspaceWrite } from "../lib/access";
import { logAudit } from "../lib/audit";
import {
  DEFAULT_TOKEN_EXPIRY_DAYS,
  MAX_TOKEN_EXPIRY_DAYS,
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from "../lib/tokens";

const tokens = new Hono<{ Bindings: Env }>();

function parseExpiryDays(value: unknown): number | null {
  if (value === undefined) return DEFAULT_TOKEN_EXPIRY_DAYS;
  if (value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TOKEN_EXPIRY_DAYS
  ) {
    throw badRequest(
      "validation_error",
      `expires_in_days must be null or an integer from 1 to ${MAX_TOKEN_EXPIRY_DAYS}`,
    );
  }
  return value;
}

tokens.post("/api/workspaces/:id/tokens", async (c) => {
  const workspaceId = c.req.param("id");
  const user = requireAuth(
    await getSessionUser(c.env, c.req.header("cookie") ?? null),
  );
  await requireWorkspaceWrite(c.env, workspaceId, user);
  const body = (await c.req.json().catch(() => ({}))) as {
    name?: unknown;
    expires_in_days?: unknown;
  };
  const name =
    typeof body.name === "string" && body.name.trim().length > 0
      ? body.name.trim()
      : "MCP token";
  if (name.length > 80) {
    throw badRequest("validation_error", "name must be at most 80 characters");
  }
  const expiresInDays = parseExpiryDays(body.expires_in_days);
  const created = await createApiToken(
    c.env,
    workspaceId,
    user.id,
    name,
    expiresInDays,
  );
  await logAudit(
    c.env,
    workspaceId,
    user.id,
    "api_token.create",
    created.record.id,
    created.record.name,
  );
  return c.json(
    {
      token: created.token,
      api_token: created.record,
      warning: "Copy this token now. It is shown once and cannot be read back.",
    },
    201,
  );
});

tokens.get("/api/workspaces/:id/tokens", async (c) => {
  const workspaceId = c.req.param("id");
  const user = requireAuth(
    await getSessionUser(c.env, c.req.header("cookie") ?? null),
  );
  await requireWorkspaceWrite(c.env, workspaceId, user);
  return c.json({ tokens: await listApiTokens(c.env, workspaceId, user.id) });
});

tokens.delete("/api/workspaces/:id/tokens/:tokenId", async (c) => {
  const workspaceId = c.req.param("id");
  const tokenId = c.req.param("tokenId");
  const user = requireAuth(
    await getSessionUser(c.env, c.req.header("cookie") ?? null),
  );
  await requireWorkspaceWrite(c.env, workspaceId, user);
  const revoked = await revokeApiToken(c.env, workspaceId, user.id, tokenId);
  if (!revoked) throw notFound("Token not found");
  await logAudit(c.env, workspaceId, user.id, "api_token.revoke", revoked.id, revoked.name);
  return c.json({ token: revoked });
});

export default tokens;
