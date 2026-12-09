import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createApiClient, type ApiAuth } from "./client.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { registerOpenTools } from "./tools/open.js";
import { registerResources, registerPrompts } from "./resources.js";
import { securitySchemesFor } from "./auth-gate.js";
import { OAUTH_CONNECT_ENABLED, SERVER_NAME, SERVER_VERSION } from "./config.js";

/**
 * Build an MCP server bound to one creditor's credential (an API key or, with
 * OAuth sign-in, a Customer API pass). The server is stateless — a fresh instance
 * is created per HTTP request, so the credential never leaks across tenants.
 * `client` is the caller's short client name (src/telemetry.ts), used as the
 * sign-up link's utm_source. `oauth` is the DEB-9577 switch (tests set it).
 */
export function buildServer(
  auth: ApiAuth,
  context: { client: string; oauth?: boolean } = { client: "unknown" },
): McpServer {
  const oauth = context.oauth ?? OAUTH_CONNECT_ENABLED;
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: "Debitura — Cross-Border Debt Collection",
    },
    {
      instructions:
        "Debitura is a global debt collection platform: submit overdue B2B/B2C claims and local " +
        "collection partners in the debtor's country recover them (no-cure-no-pay). Tools operate on " +
        "the creditor account that owns the API key. Start with `ping` to verify the connection. " +
        "`check_coverage`, `explain_process` and `start_case_link` work without an API key, for questions " +
        "before signing up. " +
        "Use `preview_case` for pricing/eligibility before `create_case`, and never submit a case " +
        "without the user's explicit confirmation — it is a legal/financial action.",
    },
  );
  const api = createApiClient(auth);
  registerReadTools(server, api);
  registerWriteTools(server, api, auth, { oauth });
  registerOpenTools(server, { client: context.client });
  // Static domain knowledge + ready-made prompts (no API key needed — same per-request path).
  registerResources(server);
  registerPrompts(server);
  if (oauth) declareSecuritySchemes(server);
  return server;
}

/**
 * Rule: with OAuth sign-in on, every tool in tools/list carries `securitySchemes`
 *       at the top level AND in `_meta` (noauth on the open tools, oauth2 + read
 *       or write on the case tools).
 * Why: ChatGPT reads the top-level field (the `_meta` copy is its back-compat
 *      mirror). McpServer 1.29 builds each tool definition from a fixed field
 *      list and drops any other field, so the finished tools/list result is
 *      rewritten here.
 * Breaks if: the SDK renames its private handler map (this throws when the
 *      server is built, so every request fails loudly — never silently without
 *      the field) or the wrapper is installed before the tools are registered.
 */
function declareSecuritySchemes(server: McpServer): void {
  type ToolsListResult = { tools: Array<Record<string, unknown> & { name: string }> };
  const handlers = (
    server.server as unknown as {
      _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
    }
  )._requestHandlers;
  const listTools = handlers?.get("tools/list");
  if (!listTools) throw new Error("MCP SDK: no tools/list handler to declare securitySchemes on");
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = (await listTools(request, extra)) as ToolsListResult;
    return {
      ...result,
      tools: result.tools.map((tool) => {
        const securitySchemes = securitySchemesFor(tool.name);
        return {
          ...tool,
          securitySchemes,
          _meta: { ...(tool._meta as Record<string, unknown> | undefined), securitySchemes },
        };
      }),
    } as never;
  });
}
