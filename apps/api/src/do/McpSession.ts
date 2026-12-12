// McpSession Durable Object, phase 6.
//
// The public MCP endpoint is stateless Streamable HTTP and is handled
// directly by the Worker (see lib/mcp.ts), so no session state is needed
// for the four read-only tools. This Durable Object class remains deployed
// because it is part of the existing Durable Object migration. If a request
// is routed to it, it delegates to the same MCP handler instead of the old
// phase 6 stub behavior.

import type { Env } from "../env";
import { handleMcpRequest } from "../lib/mcp";

export class McpSession {
  private state: Map<string, unknown>;
  private env: Env;

  constructor(_ctx: DurableObjectState, env: Env) {
    this.state = new Map();
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    return handleMcpRequest(request, this.env);
  }

  /** Session state accessor kept for future stateful MCP features. */
  getState(): Map<string, unknown> {
    return this.state;
  }
}
