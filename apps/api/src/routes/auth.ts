// Auth routes. Sign in with Google only (phase 1).
//   GET  /api/auth/me
//   GET  /api/auth/google          -> 302 to Google
//   GET  /api/auth/google/callback -> completes the code flow, sets cookie
//   POST /api/auth/signout
// The Google start and callback routes return 501 auth_not_configured while
// GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, or SESSION_SECRET are absent
// (local dev without secrets). In production the Google credentials are
// GitHub Secrets, so the 501 path does not apply there.
//
// PLACEHOLDER (GitHub SSO, HELD 2026-11-30, do not build yet):
// GitHub SSO plugs in here later as GET /api/auth/github and
// GET /api/auth/github/callback, reusing handleStart/handleCallback with a
// second provider. No GitHub auth code paths exist until that work is
// approved. The sign-in UI shows "Sign in with Google" only.

import { Hono } from "hono";
import type { Env } from "../env";
import { errorBody } from "../lib/errors";
import {
  buildGoogleAuthUrl,
  clearSessionCookieHeader,
  exchangeGoogleCode,
  getSessionUser,
  googleConfigured,
  clearOauthStateCookieHeader,
  googleRedirectUri,
  oauthStateCookieHeader,
  oauthStateCookieMatches,
  sessionCookieHeader,
  signState,
  upsertUser,
  verifyState,
} from "../lib/auth";
import { listUserWorkspaces } from "../lib/db";
import { AUTH_AUDIT_WORKSPACE_ID, logAudit } from "../lib/audit";

const auth = new Hono<{ Bindings: Env }>();

function notConfigured(): Response {
  return new Response(
    JSON.stringify(
      errorBody("auth_not_configured", "Google OAuth is not configured"),
    ),
    { status: 501, headers: { "content-type": "application/json" } },
  );
}

auth.get("/me", async (c) => {
  const user = await getSessionUser(c.env, c.req.header("cookie") ?? null);
  if (!user) return c.json({ authenticated: false });
  const workspaces = await listUserWorkspaces(c.env.DB, user.id);
  return c.json({
    authenticated: true,
    user: { id: user.id, name: user.name, email: user.email, provider: user.provider },
    workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, created_at: w.created_at })),
  });
});

auth.get("/google", async (c) => {
  if (!googleConfigured(c.env)) return notConfigured();
  const redirectUri = googleRedirectUri(c.req.url);
  const state = await signState(c.env.SESSION_SECRET ?? "", "google");
  const url = buildGoogleAuthUrl(c.env.GOOGLE_CLIENT_ID ?? "", redirectUri, state);
  const res = c.redirect(url);
  res.headers.set("Set-Cookie", oauthStateCookieHeader(state));
  return res;
});

auth.get("/google/callback", async (c) => {
  if (!googleConfigured(c.env)) return notConfigured();
  const providerError = c.req.query("error");
  if (providerError) {
    return c.json(
      errorBody("auth_failed", `OAuth provider returned error: ${providerError}`),
      400,
    );
  }
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) {
    return c.json(errorBody("auth_failed", "Missing code or state in OAuth callback"), 400);
  }
  if (
    !(await verifyState(c.env.SESSION_SECRET ?? "", state, "google")) ||
    !oauthStateCookieMatches(c.req.header("cookie") ?? null, state)
  ) {
    return c.json(errorBody("auth_failed", "Invalid or expired OAuth state"), 400);
  }
  const redirectUri = googleRedirectUri(c.req.url);
  try {
    const profile = await exchangeGoogleCode(c.env, code, redirectUri);
    const user = await upsertUser(c.env, "google", profile);
    await logAudit(c.env, AUTH_AUDIT_WORKSPACE_ID, user.id, "auth.signin", user.id, "google");
    const cookie = await sessionCookieHeader(c.env.SESSION_SECRET ?? "", user.id);
    const res = c.redirect("/");
    res.headers.append("Set-Cookie", cookie);
    res.headers.append("Set-Cookie", clearOauthStateCookieHeader());
    return res;
  } catch (err) {
    const message = err instanceof Error ? err.message : "OAuth exchange failed";
    return c.json(errorBody("auth_exchange_failed", message), 502);
  }
});

auth.post("/signout", (c) => {
  const res = c.json({ ok: true });
  res.headers.set("Set-Cookie", clearSessionCookieHeader());
  return res;
});

export default auth;
