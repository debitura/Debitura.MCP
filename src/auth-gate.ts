/**
 * API-key gate policy for the `/mcp` endpoint (DEB-4904).
 *
 * Pure, side-effect-free logic — kept out of index.ts (which binds the HTTP
 * port on import) so unit tests can exercise it without booting the server.
 */

/**
 * MCP discovery/handshake methods that return only static metadata (server info,
 * capabilities, tool/prompt/resource schemas) and never touch the Customer API.
 * These are exempt from the API-key gate so external directories (Glama et al.)
 * can health-check the `/mcp` handshake anonymously. Tool *execution*
 * (`tools/call`) and every data-returning method stay gated. Tool schemas are
 * already public via `/.well-known/mcp/server-card.json`, so nothing new leaks.
 *
 * INVARIANT — only add a method here if it invokes NO tool/resource/prompt
 * handler and makes NO upstream call. The API key only reaches the Customer API
 * via such a handler; adding a fetching method here would leak the sentinel key.
 * The open tools below are the one exception, and they never use the key.
 */
export const KEYLESS_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

/**
 * Tools that answer without an API key (DEB-9129): coverage, the collection
 * process and the sign-up link. Their handlers call only the keyless coverage
 * estimate, through a client that never carries the caller's key
 * (src/tools/open.ts).
 */
export const OPEN_TOOL_NAMES = new Set(["check_coverage", "explain_process", "start_case_link"]);

/** The tool name of a `tools/call` message, or undefined for anything else. */
export function toolCallName(msg: unknown): string | undefined {
  if (typeof msg !== "object" || msg === null) return undefined;
  const { method, params } = msg as { method?: unknown; params?: { name?: unknown } };
  if (method !== "tools/call") return undefined;
  const name = typeof params === "object" && params !== null ? params.name : undefined;
  return typeof name === "string" ? name : undefined;
}

/**
 * Rule: a keyless request is allowed only if EVERY JSON-RPC message in the body
 *       is a discovery/handshake method or a tools/call of an open tool (exact
 *       name). A batch with any other element needs a key as a whole.
 * Why: the open tools are what ChatGPT and Claude users may call before they sign
 *      up; the 16 creditor tools stay behind the key (DEB-4904, DEB-9129).
 * Breaks if: the name match is loosened (prefix, case-insensitive) or a batch is
 *      judged by its first element only.
 */
export function isKeylessRequest(body: unknown): boolean {
  const isExempt = (msg: unknown): boolean => {
    if (typeof msg !== "object" || msg === null) return false;
    const method = (msg as { method?: unknown }).method;
    if (typeof method !== "string") return false;
    if (KEYLESS_METHODS.has(method)) return true;
    const tool = toolCallName(msg);
    return tool !== undefined && OPEN_TOOL_NAMES.has(tool);
  };
  if (Array.isArray(body)) return body.length > 0 && body.every(isExempt);
  return isExempt(body);
}

/**
 * Sentinel key used to build a server for keyless discovery requests. It never
 * reaches the Customer API: discovery methods only enumerate static schemas and
 * never invoke a tool handler (the only place the key is used). Mirrors the
 * placeholder key in src/server-card.ts.
 */
export const DISCOVERY_SENTINEL_KEY = "discovery-no-auth";

// ── OAuth sign-in (DEB-9577) ─────────────────────────────────────────────────

/**
 * Rule: every tool that changes Customer API state requires write scope on a signed-in connection.
 * Why: read-only connections may inspect tasks without acting for the creditor.
 * Breaks if: a new mutating tool is left out and the MCP gate treats it as a read.
 */
export const WRITE_TOOL_NAMES = new Set([
  "answer_validation_request",
  "answer_closure_request",
  "close_case",
  "create_case",
  "upload_case_file",
  "send_case_message",
  "complete_task",
  "skip_partner_review",
  "rate_partner",
  "decide_quote",
]);

export type Credential =
  { kind: "key"; key: string } | { kind: "oauth"; token: string } | { kind: "none" };

/**
 * Rule: the `XApiKey` / `X-Api-Key` header is always an API key. A Bearer value is
 *       an API key when it is exactly 30 characters of [A-Za-z0-9_-]; with the
 *       OAuth switch on, any other Bearer value is an OAuth access token. With
 *       the switch off every Bearer value is an API key, as before DEB-9577.
 * Why: API keys must keep working unchanged, also when sent as Bearer. Core
 *      generates every creditor key as exactly 30 URL-safe base64 characters
 *      (CreditorApiKeyService.GenerateUniqueApiKey; all 129 prod keys measured
 *      2026-12-09), and an OpenIddict reference token is 43 characters.
 * Breaks if: Core changes the key length or alphabet, or the shape test is
 *      loosened; a real key would then be sent to the OAuth exchange and refused.
 */
export function classifyCredential(
  headers: Record<string, string | string[] | undefined>,
  oauthEnabled: boolean,
): Credential {
  const direct = headers["xapikey"] ?? headers["x-api-key"];
  if (typeof direct === "string" && direct.trim()) return { kind: "key", key: direct.trim() };
  const auth = headers["authorization"];
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) {
      if (!oauthEnabled || API_KEY_SHAPE.test(token)) return { kind: "key", key: token };
      return { kind: "oauth", token };
    }
  }
  return { kind: "none" };
}

const API_KEY_SHAPE = /^[A-Za-z0-9_-]{30}$/;

/** The tool names of every tools/call message in the body. */
export function toolCallNames(body: unknown): string[] {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.flatMap((msg) => {
    const tool = toolCallName(msg);
    return tool === undefined ? [] : [tool];
  });
}

/** Scopes a request needs: `read write` when it calls any write tool, else `read`. */
export function neededScopes(tools: readonly string[]): string {
  return tools.some((t) => WRITE_TOOL_NAMES.has(t)) ? "read write" : "read";
}

export type SecurityScheme = { type: "noauth" } | { type: "oauth2"; scopes: string[] };

/** ChatGPT's per-tool auth declaration (top level, mirrored in `_meta`). */
export function securitySchemesFor(tool: string): SecurityScheme[] {
  if (OPEN_TOOL_NAMES.has(tool)) return [{ type: "noauth" }];
  return [{ type: "oauth2", scopes: [WRITE_TOOL_NAMES.has(tool) ? "write" : "read"] }];
}

/** RFC 9728 metadata URL for a resource: origin + /.well-known/oauth-protected-resource + path. */
export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

export const SIGN_IN_TEXT = "Sign in to Debitura to use this tool.";
export const READ_ONLY_TEXT = "This connection can only read. Reconnect and allow changes.";

export interface Refusal {
  status: 401 | 403;
  challenge: string;
  body: unknown;
}

/**
 * Rule: a request that needs sign-in gets ONE response for every client: HTTP 401
 *       (403 `insufficient_scope` for a read connection calling a write tool) with
 *       a `WWW-Authenticate` challenge, AND a JSON-RPC body whose result is an
 *       isError tool result carrying the same challenge in
 *       `_meta["mcp/www_authenticate"]`, one per request message with an id.
 * Why: Claude starts sign-in only on a real 401 and ignores the body; ChatGPT's
 *      docs ask for the `_meta` challenge with `error` and `error_description`.
 *      No client sniffing (spike DEB-9572, mode C).
 * Breaks if: the 401 is sent from inside the MCP library (a 200), the header and
 *      `_meta` drift apart, or `error` is dropped from the challenge.
 */
export function refusal(kind: "sign-in" | "read-only", body: unknown, resource: string): Refusal {
  const metadata = protectedResourceMetadataUrl(resource);
  const [status, challenge, text] =
    kind === "sign-in"
      ? ([
          401,
          `Bearer resource_metadata="${metadata}", scope="${neededScopes(toolCallNames(body))}", error="invalid_token", error_description="${SIGN_IN_TEXT}"`,
          SIGN_IN_TEXT,
        ] as const)
      : ([
          403,
          `Bearer resource_metadata="${metadata}", scope="read write", error="insufficient_scope", error_description="${READ_ONLY_TEXT}"`,
          READ_ONLY_TEXT,
        ] as const);
  const result = (id: unknown) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    result: {
      isError: true,
      content: [{ type: "text", text }],
      _meta: { "mcp/www_authenticate": [challenge] },
    },
  });
  const idOf = (msg: unknown) =>
    typeof msg === "object" && msg !== null ? (msg as { id?: unknown }).id : undefined;
  const responseBody = Array.isArray(body)
    ? body.filter((m) => idOf(m) !== undefined).map((m) => result(idOf(m)))
    : result(idOf(body));
  return { status, challenge, body: responseBody };
}

export type GateStep =
  | { kind: "key"; key: string }
  | { kind: "keyless" }
  | { kind: "legacy-refusal" }
  | { kind: "sign-in" }
  | { kind: "swap"; token: string };

/**
 * Rule: an API key is used as sent; a request that needs no credential (discovery
 *       methods, open tools) is served keyless whatever else it carries; any other
 *       request needs a credential: with the switch off that is the pre-DEB-9577
 *       plain 401, with it on no credential means the sign-in response and an
 *       OAuth token is swapped at Core first.
 * Why: API keys and the open tools must behave exactly as before; only the
 *      case tools sit behind sign-in.
 * Breaks if: an OAuth token reaches the "key" branch (it would be sent to the
 *      Customer API), or a keyless request is swapped or refused.
 */
export function gateStep(credential: Credential, body: unknown, oauthEnabled: boolean): GateStep {
  if (credential.kind === "key") return { kind: "key", key: credential.key };
  if (isKeylessRequest(body)) return { kind: "keyless" };
  if (!oauthEnabled) return { kind: "legacy-refusal" };
  if (credential.kind === "none") return { kind: "sign-in" };
  return { kind: "swap", token: credential.token };
}

/** True when the request calls a write tool: a read connection is then refused (403). */
export function callsWriteTool(body: unknown): boolean {
  return toolCallNames(body).some((t) => WRITE_TOOL_NAMES.has(t));
}
