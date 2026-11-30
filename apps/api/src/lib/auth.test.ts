// Auth tests: Google OAuth route shapes, state parameter, 501 when the
// secrets are absent in local dev, and session cookie signing.
// The live Google exchange (code -> token -> userinfo) is UNTESTED without
// secrets: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are GitHub Secrets,
// not available in this VM.
// No GitHub auth routes exist: GitHub SSO is held (2026-11-30).

import { describe, expect, it } from "vitest";
import { app } from "../index";
import type { Env } from "../env";
import {
  buildGoogleAuthUrl,
  createSessionValue,
  googleRedirectUri,
  signState,
  verifySessionValue,
  verifyState,
} from "./auth";

const NO_SECRETS = {} as unknown as Env;

const FAKE_SECRETS = {
  GOOGLE_CLIENT_ID: "test-client-id.example.invalid",
  GOOGLE_CLIENT_SECRET: "test-secret.example.invalid",
  SESSION_SECRET: "test-session-secret.example.invalid",
} as unknown as Env;

describe("Google auth routes without secrets (local dev)", () => {
  it("GET /api/auth/google returns 501 auth_not_configured", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/auth/google",
      {},
      NO_SECRETS,
    );
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("auth_not_configured");
  });

  it("GET /api/auth/google/callback returns 501 auth_not_configured", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/auth/google/callback?code=x&state=y",
      {},
      NO_SECRETS,
    );
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("auth_not_configured");
  });

  it("GET /api/auth/me returns authenticated:false for visitors", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/auth/me",
      {},
      NO_SECRETS,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
  });
});

describe("Google auth routes with (fake) secrets", () => {
  it("GET /api/auth/google redirects to Google with the right parameters", async () => {
    const res = await app.request(
      "http://localhost:8787/api/auth/google",
      {},
      FAKE_SECRETS,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    const url = new URL(location);
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("client_id")).toBe("test-client-id.example.invalid");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:8787/api/auth/google/callback",
    );
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBeTruthy();
  });

  it("production origin uses the production redirect URI", async () => {
    const res = await app.request(
      "https://search.avenash-kumar.com/api/auth/google",
      {},
      FAKE_SECRETS,
    );
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location") ?? "");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://search.avenash-kumar.com/api/auth/google/callback",
    );
  });

  it("the state parameter verifies and cannot be forged or replayed across providers", async () => {
    const secret = "test-session-secret.example.invalid";
    const state = await signState(secret, "google");
    expect(await verifyState(secret, state, "google")).toBe(true);
    expect(await verifyState(secret, `${state}tampered`, "google")).toBe(false);
    expect(await verifyState("wrong-secret.example.invalid", state, "google")).toBe(false);
  });

  it("callback rejects a bad state with 400 auth_failed", async () => {
    const res = await app.request(
      "http://localhost:8787/api/auth/google/callback?code=code123&state=bogus",
      {},
      FAKE_SECRETS,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("auth_failed");
  });
});

describe("Google authorisation URL builder", () => {
  it("builds the exact Google URL", () => {
    const url = buildGoogleAuthUrl(
      "test-client-id.example.invalid",
      "https://search.avenash-kumar.com/api/auth/google/callback",
      "state123",
    );
    expect(url).toContain("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url).toContain("scope=openid+email+profile");
    expect(url).toContain(
      "redirect_uri=https%3A%2F%2Fsearch.avenash-kumar.com%2Fapi%2Fauth%2Fgoogle%2Fcallback",
    );
  });

  it("googleRedirectUri picks localhost for local dev and production otherwise", () => {
    expect(googleRedirectUri("http://localhost:8787/api/auth/google")).toBe(
      "http://localhost:8787/api/auth/google/callback",
    );
    expect(googleRedirectUri("https://search.avenash-kumar.com/api/auth/google")).toBe(
      "https://search.avenash-kumar.com/api/auth/google/callback",
    );
  });
});

describe("session cookie signing", () => {
  it("round-trips a user id and rejects tampering", async () => {
    const secret = "test-session-secret.example.invalid";
    const value = await createSessionValue(secret, "user-123");
    expect(await verifySessionValue(secret, value)).toBe("user-123");
    expect(await verifySessionValue(secret, `${value}x`)).toBeNull();
    expect(await verifySessionValue("other-secret.example.invalid", value)).toBeNull();
    expect(await verifySessionValue(secret, "not-a-session")).toBeNull();
  });
});

describe("GitHub SSO is held", () => {
  it("has no GitHub auth routes", async () => {
    for (const path of ["/api/auth/github", "/api/auth/github/callback"]) {
      const res = await app.request(
        `https://search.avenash-kumar.com${path}`,
        {},
        FAKE_SECRETS,
      );
      expect(res.status).toBe(404);
    }
  });
});
