// MCP endpoint, phase 6.
//   POST /mcp
//   POST /api/mcp (alias)
// Stateless Streamable HTTP with personal read-only API token auth.
// See lib/mcp.ts for the protocol and permission model.

import { Hono } from "hono";
import type { Env } from "../env";
import { handleMcpRequest } from "../lib/mcp";

const mcp = new Hono<{ Bindings: Env }>();

mcp.all("/mcp", (c) => handleMcpRequest(c.req.raw, c.env));
mcp.all("/api/mcp", (c) => handleMcpRequest(c.req.raw, c.env));

export default mcp;
