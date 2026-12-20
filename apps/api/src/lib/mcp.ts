// MCP server, phase 6.
//
// Transport: stateless Streamable HTTP. Clients POST one JSON-RPC message
// (or a batch) to /mcp and receive a JSON response. No server session is
// required, which keeps the endpoint simple on the Workers Free plan and
// works with common MCP clients and HTTP bridges.
//
// Auth: a personal read-only API token in the Authorization header. The
// token is scoped to one user and one workspace. Every tool then calls the
// same read paths as the web API: runSearch for search, the ACL-checked
// document reader for documents and chunks, and the workspace-filtered
// collection list. MCP is a new front door, not a side door around the
// Phase 3 permission checks.

import { VERSION, type Env } from "../env";
import { ApiError } from "./errors";
import { logAudit } from "./audit";
import { enforceRateLimit } from "./budget";
import { listCollections } from "./collections";
import { readDocumentForCaller } from "./documents";
import { runSearch, type Strategy } from "./search";
import {
  authenticateApiToken,
  bearerTokenFromHeaders,
  type TokenAuth,
} from "./tokens";

export const MCP_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const LATEST_MCP_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

class ToolError extends Error {}

const STRATEGIES: Strategy[] = ["keyword", "semantic", "hybrid", "adaptive"];
// One HTTP request may carry a batch, and every message in it can run a
// hybrid search plus an audit write, so the batch needs a ceiling of its
// own. Real clients send one message at a time.
export const MCP_MAX_BATCH = 20;

export const MCP_TOOLS = [
  {
    name: "search_knowledge",
    title: "Search knowledge",
    description:
      "Search the token's SearchMesh workspace. Hybrid search is the default and falls back to keyword-only when the daily AI budget is exhausted. Only documents the token owner may read are returned.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 500 },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        offset: { type: "integer", minimum: 0, default: 0 },
        strategy: {
          type: "string",
          enum: STRATEGIES,
          default: "hybrid",
        },
        rerank: { type: "boolean" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_document",
    title: "Get document",
    description:
      "Read one document by id from the token's workspace. A document the token owner may not read looks exactly like a missing document.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: { type: "string", minLength: 1 },
        max_chars: {
          type: "integer",
          minimum: 100,
          maximum: 100000,
          default: 20000,
        },
      },
      required: ["document_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_collections",
    title: "List collections",
    description: "List collections in the token's workspace.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_document_chunks",
    title: "Get document chunks",
    description:
      "Read chunks of one document by id from the token's workspace. A document the token owner may not read looks exactly like a missing document.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["document_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  const error: JsonRpcErrorBody = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

function integerArg(
  args: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function stringArg(
  args: Record<string, unknown>,
  name: string,
  maxLength: number,
): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolError(`${name} is required`);
  }
  if (value.length > maxLength) {
    throw new ToolError(`${name} must be at most ${maxLength} characters`);
  }
  return value;
}

function assertTokenWorkspace(
  auth: TokenAuth,
  args: Record<string, unknown>,
): void {
  // The published schemas do not accept a workspace id. If a client sends
  // one anyway, it can never widen the token's scope.
  const requested = args.workspace_id;
  if (requested !== undefined && requested !== auth.workspaceId) {
    throw new ToolError("Workspace not found");
  }
}

async function callTool(
  env: Env,
  auth: TokenAuth,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertTokenWorkspace(auth, args);

  if (name === "search_knowledge") {
    const query = stringArg(args, "query", 500);
    const limit = integerArg(args, "limit", 10, 1, 50);
    const offset = integerArg(args, "offset", 0, 0, 100000);
    const strategyRaw = args.strategy ?? "hybrid";
    if (
      typeof strategyRaw !== "string" ||
      !(STRATEGIES as string[]).includes(strategyRaw)
    ) {
      throw new ToolError("strategy must be keyword, semantic, hybrid, or adaptive");
    }
    const strategy = strategyRaw as Strategy;
    if (args.rerank !== undefined && typeof args.rerank !== "boolean") {
      throw new ToolError("rerank must be a boolean");
    }
    const rerank =
      typeof args.rerank === "boolean"
        ? args.rerank
        : strategy === "hybrid" || strategy === "adaptive";
    return runSearch(env, auth.workspaceId, query, limit, offset, {
      strategy,
      rerank,
      userId: auth.user.id,
    });
  }

  if (name === "list_collections") {
    return {
      workspace_id: auth.workspaceId,
      collections: await listCollections(env, auth.workspaceId),
    };
  }

  if (name === "get_document" || name === "get_document_chunks") {
    const documentId = stringArg(args, "document_id", 200);
    const readable = await readDocumentForCaller(
      env,
      auth.workspaceId,
      documentId,
      auth.user.id,
    );
    if (!readable) throw new ToolError("Document not found");

    if (name === "get_document_chunks") {
      const limit = integerArg(args, "limit", 50, 1, 200);
      const offset = integerArg(args, "offset", 0, 0, 100000);
      return {
        document: readable.document,
        chunks: readable.chunks.slice(offset, offset + limit),
        total_chunks: readable.chunks.length,
        limit,
        offset,
      };
    }

    const maxChars = integerArg(args, "max_chars", 20000, 100, 100000);
    const fullText = readable.chunks.map((chunk) => chunk.text).join("\n\n");
    return {
      document: readable.document,
      text: fullText.slice(0, maxChars),
      truncated: fullText.length > maxChars,
      chunk_count: readable.chunks.length,
    };
  }

  throw new ToolError(`Unknown tool: ${name}`);
}

function toolResult(structured: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError,
  };
}

async function handleToolsCall(
  env: Env,
  auth: TokenAuth,
  id: JsonRpcId,
  params: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(params) || typeof params.name !== "string") {
    return rpcError(id, -32602, "Invalid params: tools/call requires a tool name");
  }
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isRecord(args)) {
    return rpcError(id, -32602, "Invalid params: tool arguments must be an object");
  }

  const toolName = params.name;
  const targetId =
    typeof args.document_id === "string" ? args.document_id : auth.token.id;
  try {
    const structured = await callTool(env, auth, toolName, args);
    await logAudit(
      env,
      auth.workspaceId,
      auth.user.id,
      "mcp.tool_call",
      targetId,
      `${toolName}:success`,
    );
    return rpcResult(id, toolResult(structured));
  } catch (err) {
    await logAudit(
      env,
      auth.workspaceId,
      auth.user.id,
      "mcp.tool_call",
      targetId,
      `${toolName}:error`,
    );
    if (err instanceof ToolError || err instanceof ApiError) {
      return rpcResult(id, toolResult({ error: err.message }, true));
    }
    console.error(err);
    return rpcResult(id, toolResult({ error: "Internal server error" }, true));
  }
}

async function handleMessage(
  env: Env,
  auth: TokenAuth,
  message: unknown,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(message)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const request = message as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(request, "id");
  const id = hasId && validId(request.id) ? request.id : null;
  if (
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string" ||
    (hasId && !validId(request.id))
  ) {
    return rpcError(id, -32600, "Invalid Request");
  }

  // Notifications have no id and receive no JSON-RPC response.
  if (!hasId) return null;

  if (request.method === "initialize") {
    const params = isRecord(request.params) ? request.params : {};
    const requested = params.protocolVersion;
    const protocolVersion =
      typeof requested === "string" &&
      (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : LATEST_MCP_PROTOCOL_VERSION;
    return rpcResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "SearchMesh", version: VERSION },
      instructions:
        "SearchMesh tools are read-only and scoped to the workspace attached to your API token. Search before reading a document, and use document ids returned by search_knowledge.",
    });
  }

  if (request.method === "ping") return rpcResult(id, {});
  if (request.method === "tools/list") {
    return rpcResult(id, { tools: MCP_TOOLS });
  }
  if (request.method === "tools/call") {
    return handleToolsCall(env, auth, id, request.params);
  }

  return rpcError(id, -32601, `Method not found: ${request.method}`);
}

function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

function acceptAllowed(request: Request): boolean {
  const accept = request.headers.get("accept");
  if (!accept) return true;
  return (
    accept.includes("application/json") ||
    accept.includes("text/event-stream") ||
    accept.includes("*/*")
  );
}

/** Handle one stateless Streamable HTTP MCP request. */
export async function handleMcpRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(rpcError(null, -32000, "Method not allowed"), 405, {
      allow: "POST",
    });
  }
  if (!originAllowed(request)) {
    return jsonResponse(rpcError(null, -32000, "Origin not allowed"), 403);
  }
  if (!acceptAllowed(request)) {
    return jsonResponse(rpcError(null, -32000, "Not acceptable"), 406);
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return jsonResponse(
      rpcError(null, -32000, "Content-Type must be application/json"),
      415,
    );
  }
  const protocolHeader = request.headers.get("mcp-protocol-version");
  if (
    protocolHeader &&
    !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(protocolHeader)
  ) {
    return jsonResponse(
      rpcError(null, -32600, `Unsupported MCP protocol version: ${protocolHeader}`),
      400,
    );
  }

  const auth = await authenticateApiToken(
    env,
    bearerTokenFromHeaders(request.headers),
  );
  if (!auth) {
    return jsonResponse(
      rpcError(null, -32001, "Unauthorized: a valid SearchMesh API token is required"),
      401,
      { "www-authenticate": 'Bearer realm="SearchMesh MCP"' },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
  }

  try {
    await enforceRateLimit(
      env, `mcp:token:${auth.token.id}`, 120, 60,
    );
  } catch {
    return jsonResponse(rpcError(null, -32000, "Too many requests, please slow down"), 429);
  }
  if (Array.isArray(body)) {
    if (body.length > MCP_MAX_BATCH) {
      return jsonResponse(
        rpcError(null, -32600, `A batch may hold at most ${MCP_MAX_BATCH} messages`), 400,
      );
    }
    if (body.length === 0) {
      return jsonResponse(rpcError(null, -32600, "Invalid Request"), 400);
    }
    const responses: Record<string, unknown>[] = [];
    for (const message of body) {
      const response = await handleMessage(env, auth, message);
      if (response) responses.push(response);
    }
    if (responses.length === 0) return new Response(null, { status: 202 });
    return jsonResponse(responses);
  }

  const response = await handleMessage(env, auth, body);
  if (!response) return new Response(null, { status: 202 });
  return jsonResponse(response);
}
