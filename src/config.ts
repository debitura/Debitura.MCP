import { createRequire } from "node:module";

// Single source of truth for the version: package.json. Imported via createRequire
// so it works under "module": "Node16" without a JSON import assertion, and resolves
// from the package root whether running from src/ (tsx) or dist/.
const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

/** Base URL of the Debitura Customer API this server proxies. */
export const API_BASE_URL =
  process.env.DEBITURA_API_BASE_URL ?? "https://customer-api.debitura.com";

/** Port the streamable-HTTP MCP endpoint listens on. */
export const PORT = Number(process.env.PORT ?? 3000);

export const SERVER_NAME = "debitura";
/** Derived from package.json — the single source of truth for the version. */
export const SERVER_VERSION: string = pkg.version;

/**
 * Base URL of the creditor app the `start_case_link` tool links to (DEB-9129).
 * Test: https://testapp.debitura.com
 */
export const APP_BASE_URL = process.env.DEBITURA_APP_BASE_URL ?? "https://app.debitura.com";

/** Open-tool calls allowed per client IP per minute (DEB-9129). */
export const OPEN_TOOLS_RATE_LIMIT_PER_MINUTE = positiveInt(
  process.env.OPEN_TOOLS_RATE_LIMIT_PER_MINUTE,
  60,
);

/**
 * OAuth sign-in for ChatGPT and Claude (DEB-9577), the MCP half of the epic's
 * `FeatureEnablers:OAuthConnectEnabled`. Off unless exactly "true"; off means
 * every request behaves as before DEB-9577.
 */
export const OAUTH_CONNECT_ENABLED = process.env.OAUTH_CONNECT_ENABLED === "true";

/** This server's OAuth resource identifier: the audience Core issues tokens for. Never the request host. */
export const MCP_RESOURCE_URL = process.env.MCP_RESOURCE_URL ?? "https://mcp.debitura.com/mcp";

/** Core's OAuth issuer, exactly as OpenIddict states it (trailing slash included). */
export const OAUTH_AUTHORIZATION_SERVER =
  process.env.OAUTH_AUTHORIZATION_SERVER ?? "https://auth.debitura.com/";

/** Core API host that serves POST /oauth-connect/exchange. Test: https://testapi.debitura.com */
export const CORE_API_BASE_URL = process.env.CORE_API_BASE_URL ?? "https://api.debitura.com";

/** This server's machine key for the exchange (Core's `XApiKeyMcpExchange`). Secret. */
export const MCP_EXCHANGE_KEY = process.env.MCP_EXCHANGE_KEY?.trim() || undefined;

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
