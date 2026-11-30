// SearchMesh Worker environment bindings.
// Secret names only here, never values. Values come from wrangler secrets
// or GitHub Secrets at deploy time.
export interface Env {
  DB: D1Database;
  BUDGET_COUNTER: DurableObjectNamespace;
  MCP_SESSION: DurableObjectNamespace;
  INGEST_QUEUE: Queue<unknown>;
  CRAWL_QUEUE: Queue<unknown>;
  VECTORS: VectorizeIndex;
  ORIGINALS: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;
  ENVIRONMENT?: string;
  SESSION_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // GitHub SSO is HELD (decided 2026-11-30). No GITHUB_CLIENT_ID or
  // GITHUB_CLIENT_SECRET here until that work is approved; see the
  // placeholder comment at the top of src/lib/auth.ts.
}

export const VERSION = "0.1.0";

// Production origin for the OAuth redirect URIs the user configures in the
// Google and GitHub OAuth apps. Local wrangler dev uses the localhost
// origin instead, see redirectUriFor() in lib/auth.ts.
export const PRODUCTION_ORIGIN = "https://search.avenash-kumar.com";
export const LOCAL_DEV_ORIGIN = "http://localhost:8787";
