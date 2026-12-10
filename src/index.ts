import express from "express";
import type { Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";
import { buildServerCard, type ServerCard } from "./server-card.js";
import {
  toolCallName,
  classifyCredential,
  callsWriteTool,
  gateStep,
  refusal,
  protectedResourceMetadataUrl,
  OPEN_TOOL_NAMES,
  DISCOVERY_SENTINEL_KEY,
} from "./auth-gate.js";
import {
  CORE_API_BASE_URL,
  MCP_EXCHANGE_KEY,
  MCP_RESOURCE_URL,
  OAUTH_AUTHORIZATION_SERVER,
  OAUTH_CONNECT_ENABLED,
  OPEN_TOOLS_RATE_LIMIT_PER_MINUTE,
  PORT,
  SERVER_VERSION,
} from "./config.js";
import { apiKeyAuth, passAuth, type ApiAuth } from "./client.js";
import { PassExchange } from "./oauth.js";
import { FixedWindowLimiter, clientIp } from "./rate-limit.js";
import { clientName, trackToolCall, type ToolCallEvent } from "./telemetry.js";
import { resolveCountry } from "./countries.js";

const app = express();
// Base64 file uploads up to 25 MB → ~34 MB JSON payloads.
app.use(express.json({ limit: "40mb" }));

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok", version: SERVER_VERSION });
});

// OpenAI verifies ownership of this production hostname before scanning the directory app.
app.get("/.well-known/openai-apps-challenge", (req, res) => {
  if (req.hostname !== "mcp.debitura.com") {
    res.sendStatus(404);
    return;
  }
  res.type("text/plain").send("vaJgO6CvDb7zHjHCX1ZVqoCBIxpjCjFhU4XG7ZKXI14");
});

// Static server card for directory scanners (Smithery et al.) that can't complete
// an authenticated tools/list scan. Built once on first request and cached — it's
// derived purely from the registered tool/resource/prompt set, so it never changes
// at runtime. See src/server-card.ts.
let cardPromise: Promise<ServerCard> | undefined;
app.get("/.well-known/mcp/server-card.json", async (_req, res) => {
  try {
    cardPromise ??= buildServerCard();
    res.json(await cardPromise);
  } catch (err) {
    cardPromise = undefined; // let the next request retry
    console.error("Failed to build server card:", err);
    res.status(500).json({ error: "Failed to build server card" });
  }
});

// RFC 9728 protected-resource metadata (DEB-9577): where ChatGPT and Claude find
// the sign-in server. Only while OAuth sign-in is switched on; 404 otherwise.
if (OAUTH_CONNECT_ENABLED) {
  const metadata = {
    resource: MCP_RESOURCE_URL,
    authorization_servers: [OAUTH_AUTHORIZATION_SERVER],
    scopes_supported: ["read", "write"],
    bearer_methods_supported: ["header"],
  };
  const paths = [
    "/.well-known/oauth-protected-resource",
    new URL(protectedResourceMetadataUrl(MCP_RESOURCE_URL)).pathname,
  ];
  app.get([...new Set(paths)], (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.json(metadata);
  });
}

const passes = new PassExchange({ coreBaseUrl: CORE_API_BASE_URL, exchangeKey: MCP_EXCHANGE_KEY });

const openToolLimiter = new FixedWindowLimiter(OPEN_TOOLS_RATE_LIMIT_PER_MINUTE);
const MAX_EVENTS_PER_REQUEST = 20;

app.post("/mcp", async (req: Request, res: Response) => {
  const credential = classifyCredential(req.headers, OAUTH_CONNECT_ENABLED);
  const authType: ToolCallEvent["authType"] =
    credential.kind === "key" ? "key" : credential.kind === "oauth" ? "oauth" : "none";
  const client = clientName(req.headers["user-agent"]);
  const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
  const toolCalls = messages.flatMap((msg) => {
    const tool = toolCallName(msg);
    return tool === undefined ? [] : [{ tool, msg }];
  });
  // Rule: at most MAX_EVENTS_PER_REQUEST telemetry events per HTTP request.
  // Why: a batch can hold thousands of tools/call messages (40 MB body limit);
  //      one event each would flood App Insights and the single worker's sockets.
  // Breaks if: events are sent per message without the cap.
  const track = (rateLimited: boolean) => {
    for (const { tool, msg } of toolCalls.slice(0, MAX_EVENTS_PER_REQUEST)) {
      const open = OPEN_TOOL_NAMES.has(tool);
      const args = (msg as { params?: { arguments?: { country?: unknown } } }).params?.arguments;
      trackToolCall({
        // Rule: only tool-shaped names (^[a-z0-9_]{1,64}$) reach the event; anything else is "invalid".
        // Why: the caller chooses the name, and events must carry no free text a
        //      person could put personal data in.
        // Breaks if: the raw name is recorded.
        tool: /^[a-z0-9_]{1,64}$/.test(tool) ? tool : "invalid",
        client,
        authenticated: credential.kind !== "none",
        authType,
        rateLimited: rateLimited && open,
        country: open
          ? (resolveCountry(typeof args?.country === "string" ? args.country : undefined)?.alpha2 ??
            "unresolved")
          : undefined,
      });
    }
  };
  const refuse = (kind: "sign-in" | "read-only") => {
    const r = refusal(kind, req.body, MCP_RESOURCE_URL);
    track(false);
    res.setHeader("WWW-Authenticate", r.challenge);
    res.status(r.status).json(r.body);
  };

  // Who reaches the Customer API for this request. Requests that need no
  // credential (the discovery/handshake methods and the open tools, DEB-9129) get a
  // sentinel key that never reaches the Customer API: no keyed tool handler runs
  // for them, and the open tools never use it. An OAuth token on them is not swapped.
  let auth: ApiAuth;
  const step = gateStep(credential, req.body, OAUTH_CONNECT_ENABLED);
  if (step.kind === "key") {
    auth = apiKeyAuth(step.key);
  } else if (step.kind === "keyless") {
    auth = apiKeyAuth(DISCOVERY_SENTINEL_KEY);
  } else if (step.kind === "legacy-refusal") {
    // Before DEB-9577 (and with the switch off): a plain 401, no sign-in challenge,
    // and — as before — not sent to telemetry (only sign-in refusals are counted).
    res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message:
          "Missing API key. Send your Debitura API key in the 'XApiKey' header (or 'Authorization: Bearer <key>'). Get your key at https://app.debitura.com/CreditorApiKey",
      },
      id: null,
    });
    return;
  } else if (step.kind === "sign-in") {
    refuse("sign-in");
    return;
  } else {
    // Rule: an OAuth token is swapped at Core for a Customer API pass before the
    //       MCP library runs; a refused token gets the sign-in response, our own
    //       failure a 503 with no challenge, and a read connection calling a
    //       write tool a 403 insufficient_scope. Only the pass reaches the
    //       Customer API, never the assistant's token.
    // Why: Claude renews only on a real 401/403 (the library answers 200); the
    //      MCP spec forbids passing the token on (DEB-9571 rule 1).
    // Breaks if: the swap moves into a tool handler, "unavailable" is answered
    //      with 401, or the token is put on a Customer API request.
    const { token } = step;
    const swapped = await passes.exchange(token);
    if (swapped.kind === "invalid") {
      refuse("sign-in");
      return;
    }
    if (swapped.kind === "unavailable") {
      track(false);
      res.status(503).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Debitura sign-in is temporarily unavailable. Try again shortly.",
        },
        id: null,
      });
      return;
    }
    if (swapped.access === "read" && callsWriteTool(req.body)) {
      refuse("read-only");
      return;
    }
    auth = passAuth(swapped.pass, () => passes.forget(token));
  }

  const openCalls = toolCalls.filter((c) => OPEN_TOOL_NAMES.has(c.tool)).length;
  // Rule: every open-tool call in a request counts, and a request over the
  //       limit is refused whole (429), even if it also calls a keyed tool.
  // Why: an API key is never validated here, so exempting batches that carry a
  //      keyed tool would let anyone send a dummy key plus thousands of open
  //      calls; no real client mixes the two in one batch.
  // Breaks if: open calls are left uncounted for any request shape.
  const retryAfter = openCalls > 0 ? openToolLimiter.take(clientIp(req), openCalls) : 0;
  track(retryAfter > 0);

  if (retryAfter > 0) {
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({
      jsonrpc: "2.0",
      error: { code: -32029, message: "Too many requests: try again in a minute." },
      id: null,
    });
    return;
  }

  // Stateless mode: fresh server + transport per request, bound to this credential.
  const server = buildServer(auth, { client });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Plain JSON responses instead of SSE: this server is stateless and sits
    // behind the Cloudflare proxy, where buffered JSON is the robust choice.
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Stateless server: no SSE notification stream, no sessions to terminate.
const methodNotAllowed = (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed. This server is stateless — POST /mcp only.",
    },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(PORT, () => {
  console.log(`Debitura MCP server listening on :${PORT} (POST /mcp)`);
});
