import createClient, { type Client } from "openapi-fetch";
import type { paths } from "./generated/customer-api.js";
import { API_BASE_URL, SERVER_VERSION } from "./config.js";

export type CustomerApiClient = Client<paths>;

/**
 * How this request reaches the Customer API: a creditor's API key (`XApiKey`) or,
 * for a connected assistant (DEB-9577), the 10-minute pass from Core's exchange
 * (`Authorization: Bearer cdt1.…`). Either one IS the tenant boundary.
 * `onUnauthorized` runs when the Customer API answers 401 (a pass whose
 * connection was cut), so the cached pass is dropped.
 */
export interface ApiAuth {
  headers: Record<string, string>;
  delegated: boolean;
  onUnauthorized?: () => void;
}

export function apiKeyAuth(apiKey: string): ApiAuth {
  return { headers: { XApiKey: apiKey }, delegated: false };
}

export function passAuth(pass: string, onUnauthorized: () => void): ApiAuth {
  return { headers: { Authorization: `Bearer ${pass}` }, delegated: true, onUnauthorized };
}

/** Typed fetch client for the Debitura Customer API, scoped to one creditor. */
export function createApiClient(auth: ApiAuth): CustomerApiClient {
  const client = createClient<paths>({
    baseUrl: API_BASE_URL,
    headers: {
      ...auth.headers,
      "User-Agent": `debitura-mcp/${SERVER_VERSION}`,
    },
  });
  const { onUnauthorized } = auth;
  if (onUnauthorized) {
    client.use({
      onResponse({ response }) {
        if (response.status === 401) onUnauthorized();
        return undefined;
      },
    });
  }
  return client;
}
