// Personal read-only API tokens for MCP clients, phase 6.
//
// A token belongs to one signed-in user and one workspace. MCP calls made
// with it run as that user in that workspace, so the existing workspace
// isolation and per-document ACL checks decide what can be read. The
// plaintext token is returned once at creation. D1 stores only its
// SHA-256 hash, a short last-four hint for the settings list, and the
// expiry and revocation timestamps.

import type { Env } from "../env";
import { isMember, newId, nowMs, sha256Hex, type UserRow } from "./db";
import { checkBudget } from "./budget";

export const MCP_READ_SCOPE = "mcp:read";
export const TOKEN_PREFIX = "sm_mcp_";
export const DEFAULT_TOKEN_EXPIRY_DAYS = 90;
export const MAX_TOKEN_EXPIRY_DAYS = 365;

export interface ApiTokenRow {
  id: string;
  workspace_id: string;
  user_id: string;
  name: string;
  token_hash: string;
  token_last4: string;
  scope: string;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  created_at: number;
}

export interface PublicApiToken {
  id: string;
  workspace_id: string;
  name: string;
  token_hint: string;
  scope: string;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  created_at: number;
}

export interface TokenAuth {
  token: ApiTokenRow;
  user: UserRow;
  workspaceId: string;
}

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Create a new plaintext token. 32 random bytes, shown once to the user. */
export function generateApiToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${TOKEN_PREFIX}${base64urlEncode(bytes)}`;
}

export async function hashApiToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export function publicApiToken(row: ApiTokenRow): PublicApiToken {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    token_hint: `${TOKEN_PREFIX}...${row.token_last4}`,
    scope: row.scope,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

export function isTokenUsable(row: ApiTokenRow, now = nowMs()): boolean {
  if (row.scope !== MCP_READ_SCOPE) return false;
  if (row.revoked_at !== null) return false;
  if (row.expires_at !== null && row.expires_at <= now) return false;
  return true;
}

export async function createApiToken(
  env: Env,
  workspaceId: string,
  userId: string,
  name: string,
  expiresInDays: number | null,
  now = nowMs(),
): Promise<{ token: string; record: PublicApiToken }> {
  const plaintext = generateApiToken();
  const row: ApiTokenRow = {
    id: newId(),
    workspace_id: workspaceId,
    user_id: userId,
    name,
    token_hash: await hashApiToken(plaintext),
    token_last4: plaintext.slice(-4),
    scope: MCP_READ_SCOPE,
    expires_at:
      expiresInDays === null ? null : now + expiresInDays * 24 * 60 * 60 * 1000,
    revoked_at: null,
    last_used_at: null,
    created_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO api_tokens
       (id, workspace_id, user_id, name, token_hash, token_last4, scope,
        expires_at, revoked_at, last_used_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id,
      row.workspace_id,
      row.user_id,
      row.name,
      row.token_hash,
      row.token_last4,
      row.scope,
      row.expires_at,
      row.revoked_at,
      row.last_used_at,
      row.created_at,
    )
    .run();
  return { token: plaintext, record: publicApiToken(row) };
}

/** A user's own tokens in one workspace, newest first. Hashes never leave D1. */
export async function listApiTokens(
  env: Env,
  workspaceId: string,
  userId: string,
): Promise<PublicApiToken[]> {
  const result = await env.DB.prepare(
    `SELECT id, workspace_id, user_id, name, token_hash, token_last4, scope,
            expires_at, revoked_at, last_used_at, created_at
     FROM api_tokens
     WHERE workspace_id = ? AND user_id = ?
     ORDER BY created_at DESC`,
  )
    .bind(workspaceId, userId)
    .all<ApiTokenRow>();
  return (result.results ?? []).map(publicApiToken);
}

/**
 * Revoke one of the caller's own tokens. Returns the public record, or null
 * when the token does not exist in this workspace for this user. Revoking
 * an already revoked token is a no-op that still returns the record.
 */
export async function revokeApiToken(
  env: Env,
  workspaceId: string,
  userId: string,
  tokenId: string,
  now = nowMs(),
): Promise<PublicApiToken | null> {
  const row = await env.DB.prepare(
    `SELECT id, workspace_id, user_id, name, token_hash, token_last4, scope,
            expires_at, revoked_at, last_used_at, created_at
     FROM api_tokens
     WHERE id = ? AND workspace_id = ? AND user_id = ?`,
  )
    .bind(tokenId, workspaceId, userId)
    .first<ApiTokenRow>();
  if (!row) return null;
  if (row.revoked_at === null) {
    await env.DB.prepare(
      "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND user_id = ?",
    )
      .bind(now, tokenId, workspaceId, userId)
      .run();
    row.revoked_at = now;
  }
  return publicApiToken(row);
}

/** Read a bearer token from Authorization, with X-API-Key as a fallback. */
export function bearerTokenFromHeaders(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  if (authorization) {
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const apiKey = headers.get("x-api-key");
  return apiKey ? apiKey.trim() : null;
}

/**
 * Authenticate an MCP token. Every failure returns null so the endpoint can
 * answer one generic unauthorized error: a caller cannot tell a wrong token
 * from an expired, revoked, or membership-removed one.
 */
export async function authenticateApiToken(
  env: Env,
  plaintext: string | null,
  now = nowMs(),
): Promise<TokenAuth | null> {
  if (!plaintext || !plaintext.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await hashApiToken(plaintext);
  const row = await env.DB.prepare(
    `SELECT id, workspace_id, user_id, name, token_hash, token_last4, scope,
            expires_at, revoked_at, last_used_at, created_at
     FROM api_tokens WHERE token_hash = ?`,
  )
    .bind(tokenHash)
    .first<ApiTokenRow>();
  if (!row || !isTokenUsable(row, now)) return null;

  const user = await env.DB.prepare(
    "SELECT id, provider, provider_user_id, name, email, created_at FROM users WHERE id = ?",
  )
    .bind(row.user_id)
    .first<UserRow>();
  if (!user) return null;

  // Membership is re-checked on every call. Removing a user from the
  // workspace immediately disables their tokens, even before revocation.
  if (!(await isMember(env.DB, row.workspace_id, user.id))) return null;

  await touchTokenLastUsed(env, row, now);
  return { token: row, user, workspaceId: row.workspace_id };
}

async function touchTokenLastUsed(
  env: Env,
  row: ApiTokenRow,
  now: number,
): Promise<void> {
  // At most one last-used write per token per day, and only when the D1
  // write budget allows it. This metadata must never break an MCP call.
  if (row.last_used_at !== null && now - row.last_used_at < 24 * 60 * 60 * 1000) {
    return;
  }
  try {
    const { allowed } = await checkBudget(env, row.workspace_id, "d1_writes", 1);
    if (!allowed) return;
    await env.DB.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
      .bind(now, row.id)
      .run();
    row.last_used_at = now;
  } catch {
    // Best effort only.
  }
}
