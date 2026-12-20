// Session cookies and Google OAuth (server-side code flow).
// Sign in with Google only (phase 1). No passwords. Secrets are read by
// name only from the environment: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
// SESSION_SECRET. Until they exist, the Google auth routes return 501
// auth_not_configured.
//
// Redirect URI (fixed, configured by the user in the Google OAuth app):
//   https://search.avenash-kumar.com/api/auth/google/callback
// Local wrangler dev also accepts the http://localhost:8787 origin.
// The token exchange and userinfo fetch below are real code against
// Google's real endpoints. They are UNTESTED without secrets: the client
// credentials are GitHub Secrets, not available in this VM, so no test in
// this repo can complete a real Google exchange until deploy time.
//
// PLACEHOLDER (GitHub SSO, HELD 2026-11-30, do not build yet):
// GitHub SSO plugs in here later as a second provider alongside Google:
// a githubConfigured() check, a buildGithubAuthUrl() pointing at
// github.com/login/oauth/authorize with scope user:email, an
// exchangeGithubCode() against github.com/login/oauth/access_token plus
// api.github.com/user and /user/emails, routes GET /api/auth/github and
// GET /api/auth/github/callback, and GITHUB_CLIENT_ID /
// GITHUB_CLIENT_SECRET env names. No GitHub auth code paths exist until
// that work is approved.

import { LOCAL_DEV_ORIGIN, PRODUCTION_ORIGIN, type Env } from "../env";
import { newId, nowMs, type UserRow } from "./db";

export const SESSION_COOKIE = "sm_session";
export const OAUTH_STATE_COOKIE = "sm_oauth_state";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Only "google" in phase 1. GitHub SSO is held; see the placeholder above.
export type OAuthProvider = "google";

// ---------------------------------------------------------------------------
// base64url helpers (no Buffer in the Workers runtime)
// ---------------------------------------------------------------------------

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function textEncode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncode(data));
  return new Uint8Array(sig);
}

/** Compare two signatures without leaking where they first differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Session cookie (signed, HttpOnly)
// ---------------------------------------------------------------------------

export async function createSessionValue(
  secret: string,
  userId: string,
): Promise<string> {
  const payload = base64urlEncode(
    textEncode(JSON.stringify({ uid: userId, exp: nowMs() + SESSION_TTL_MS })),
  );
  const sig = base64urlEncode(await hmacSha256(secret, `v1.${payload}`));
  return `v1.${payload}.${sig}`;
}

export async function verifySessionValue(
  secret: string,
  value: string,
): Promise<string | null> {
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, payload, sig] = parts;
  const expected = base64urlEncode(await hmacSha256(secret, `v1.${payload}`));
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(base64urlDecode(payload)),
    ) as { uid?: unknown; exp?: unknown };
    if (typeof parsed.uid !== "string") return null;
    if (typeof parsed.exp !== "number" || parsed.exp < nowMs()) return null;
    return parsed.uid;
  } catch {
    return null;
  }
}

export function sessionCookieHeader(secret: string, userId: string): Promise<string> {
  return createSessionValue(secret, userId).then(
    (value) =>
      `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
  );
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function readSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${SESSION_COOKIE}=`)) {
      return trimmed.slice(SESSION_COOKIE.length + 1);
    }
  }
  return null;
}

export async function getSessionUser(
  env: Env,
  cookieHeader: string | null,
): Promise<UserRow | null> {
  if (!env.SESSION_SECRET) return null;
  const raw = readSessionCookie(cookieHeader);
  if (!raw) return null;
  const userId = await verifySessionValue(env.SESSION_SECRET, raw);
  if (!userId) return null;
  const user = await env.DB.prepare(
    "SELECT id, provider, provider_user_id, name, email, created_at FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<UserRow>();
  return user ?? null;
}

// ---------------------------------------------------------------------------
// Google OAuth configuration and redirect URI
// ---------------------------------------------------------------------------

export function googleConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.SESSION_SECRET);
}

/**
 * The Google redirect URI for this request. Production uses the fixed
 * search.avenash-kumar.com URL; local wrangler dev (origin
 * http://localhost:8787) uses the localhost callback. Any other origin
 * falls back to the production URL, which is the one configured in the
 * Google OAuth app.
 */
export function googleRedirectUri(requestUrl: string): string {
  const origin = new URL(requestUrl).origin;
  const base =
    origin === LOCAL_DEV_ORIGIN || origin === "http://127.0.0.1:8787"
      ? origin
      : PRODUCTION_ORIGIN;
  return `${base}/api/auth/google/callback`;
}

// ---------------------------------------------------------------------------
// OAuth state (signed, 10 minute expiry, binds the callback to Google)
// ---------------------------------------------------------------------------

export async function signState(secret: string, provider: OAuthProvider): Promise<string> {
  const payload = base64urlEncode(
    textEncode(
      JSON.stringify({ provider, nonce: newId(), exp: nowMs() + STATE_TTL_MS }),
    ),
  );
  const sig = base64urlEncode(await hmacSha256(secret, `state.${payload}`));
  return `${payload}.${sig}`;
}

export async function verifyState(
  secret: string,
  state: string,
  provider: OAuthProvider,
): Promise<boolean> {
  const parts = state.split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = base64urlEncode(await hmacSha256(secret, `state.${payload}`));
  if (!timingSafeEqual(sig, expected)) return false;
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(base64urlDecode(payload)),
    ) as { provider?: unknown; exp?: unknown };
    if (parsed.provider !== provider) return false;
    if (typeof parsed.exp !== "number" || parsed.exp < nowMs()) return false;
    return true;
  } catch {
    return false;
  }
}

// The signed state alone only proves SearchMesh issued it, not that this
// browser started the sign-in. Without that link, a sign-in link started
// in one browser can be finished in another, which signs the second
// person into the first person's account (login CSRF). The start route
// therefore also sets the state in a short-lived HttpOnly cookie, and the
// callback requires the two to match. SameSite=Lax is what lets the cookie
// ride along on Google's top-level redirect back.
export function oauthStateCookieHeader(state: string): string {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=${STATE_TTL_MS / 1000}`;
}

export function clearOauthStateCookieHeader(): string {
  return `${OAUTH_STATE_COOKIE}=; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function oauthStateCookieMatches(cookieHeader: string | null, state: string): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${OAUTH_STATE_COOKIE}=`)) {
      return timingSafeEqual(trimmed.slice(OAUTH_STATE_COOKIE.length + 1), state);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Google authorisation URL
// ---------------------------------------------------------------------------

export function buildGoogleAuthUrl(
  clientId: string,
  redirectUri: string,
  state: string,
): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Google token exchange and userinfo fetch (real Google endpoints).
// UNTESTED without secrets: the credentials are GitHub Secrets, not
// available in this VM, so no test here can run this exchange.
// ---------------------------------------------------------------------------

export interface ProviderProfile {
  providerUserId: string;
  name: string | null;
  email: string | null;
}

export async function exchangeGoogleCode(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<ProviderProfile> {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID ?? "",
      client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`Google token exchange failed with status ${tokenRes.status}`);
  }
  const token = (await tokenRes.json()) as { access_token?: string };
  if (!token.access_token) throw new Error("Google token exchange returned no access token");
  const meRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${token.access_token}` },
  });
  if (!meRes.ok) {
    throw new Error(`Google userinfo fetch failed with status ${meRes.status}`);
  }
  const me = (await meRes.json()) as {
    sub?: string;
    name?: string;
    email?: string;
  };
  if (!me.sub) throw new Error("Google userinfo returned no user id");
  return { providerUserId: me.sub, name: me.name ?? null, email: me.email ?? null };
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export async function upsertUser(
  env: Env,
  provider: OAuthProvider,
  profile: ProviderProfile,
): Promise<UserRow> {
  const existing = await env.DB.prepare(
    "SELECT id, provider, provider_user_id, name, email, created_at FROM users WHERE provider = ? AND provider_user_id = ?",
  )
    .bind(provider, profile.providerUserId)
    .first<UserRow>();
  if (existing) {
    await env.DB.prepare("UPDATE users SET name = ?, email = ? WHERE id = ?")
      .bind(profile.name, profile.email, existing.id)
      .run();
    return { ...existing, name: profile.name, email: profile.email };
  }
  const user: UserRow = {
    id: newId(),
    provider,
    provider_user_id: profile.providerUserId,
    name: profile.name,
    email: profile.email,
    created_at: nowMs(),
  };
  await env.DB.prepare(
    "INSERT INTO users (id, provider, provider_user_id, name, email, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(user.id, user.provider, user.provider_user_id, user.name, user.email, user.created_at)
    .run();
  return user;
}
