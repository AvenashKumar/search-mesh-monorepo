// McpSession Durable Object.
// STUB for phase 6 (MCP server). This skeleton holds session state in
// memory only and implements no MCP protocol yet: every request returns
// 501 mcp_not_implemented. Do not treat this as a working MCP server.

export class McpSession {
  private state: Map<string, unknown>;

  constructor(_ctx: DurableObjectState, _env: unknown) {
    this.state = new Map();
  }

  async fetch(_request: Request): Promise<Response> {
    return Response.json(
      {
        error: {
          code: "mcp_not_implemented",
          message: "MCP sessions arrive in phase 6; this is a stub",
        },
      },
      { status: 501 },
    );
  }

  /** Session state accessor for the phase 6 implementation. */
  getState(): Map<string, unknown> {
    return this.state;
  }
}
