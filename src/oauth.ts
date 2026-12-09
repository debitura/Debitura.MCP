import { createHash } from "node:crypto";

/**
 * Swaps a connected assistant's OAuth access token for a 10-minute Customer API
 * pass at Core (`POST /oauth-connect/exchange`, DEB-9574) and caches the pass.
 *
 * The assistant's token never leaves this process except to Core's exchange: the
 * MCP spec forbids passing it on, and the Customer API only accepts the pass.
 */

export type Access = "read" | "write";

export type ExchangeResult =
  { kind: "pass"; pass: string; access: Access } | { kind: "invalid" } | { kind: "unavailable" };

interface CachedPass {
  pass: string;
  access: Access;
  reuseUntil: number;
}

export interface PassExchangeOptions {
  coreBaseUrl: string;
  exchangeKey: string | undefined;
  fetchFn?: typeof fetch;
  now?: () => number;
  maxEntries?: number;
  timeoutMs?: number;
}

/** A pass is reused until this long before Core says it expires. */
const REUSE_MARGIN_MS = 60_000;

export class PassExchange {
  private readonly cache = new Map<string, CachedPass>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: PassExchangeOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.maxEntries = options.maxEntries ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  /**
   * Rule: Core's 200 is a pass, cached by the SHA-256 of the token until 60 s
   *       before its expiry; Core's 401 `{"error":"invalid_token"}` is "sign in
   *       again" and is not cached; anything else (another 401 body, 404 with
   *       Core's switch off, 5xx, timeout, network error, malformed 200, no
   *       exchange key configured) is "unavailable" and is not cached.
   * Why: only the exchange's own refusal proves the token is bad. Answering our
   *      own fault (wrong machine key, Core down) with 401 would send every
   *      connected user round the sign-in loop for nothing.
   * Breaks if: a non-invalid_token failure maps to "invalid", a failure is
   *      cached, or the raw token becomes the cache key or reaches a log.
   */
  async exchange(token: string): Promise<ExchangeResult> {
    const key = cacheKey(token);
    const cached = this.cache.get(key);
    if (cached && this.now() < cached.reuseUntil) {
      return { kind: "pass", pass: cached.pass, access: cached.access };
    }
    if (cached) this.cache.delete(key);

    if (!this.options.exchangeKey) {
      console.error("OAuth exchange unavailable: MCP_EXCHANGE_KEY is not set");
      return { kind: "unavailable" };
    }

    let response: Response;
    try {
      response = await this.fetchFn(new URL("/oauth-connect/exchange", this.options.coreBaseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          XApiKeyMcpExchange: this.options.exchangeKey,
        },
        body: JSON.stringify({ accessToken: token }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      console.error(`OAuth exchange unavailable: ${(err as Error)?.name ?? "request failed"}`);
      return { kind: "unavailable" };
    }

    const body = (await response.json().catch(() => undefined)) as
      | { error?: unknown; accessToken?: unknown; access?: unknown; expiresAtUtc?: unknown }
      | undefined;

    if (response.status === 401 && body?.error === "invalid_token") return { kind: "invalid" };
    if (response.status !== 200) {
      console.error(`OAuth exchange unavailable: Core answered HTTP ${response.status}`);
      return { kind: "unavailable" };
    }

    const expiresAt = typeof body?.expiresAtUtc === "string" ? Date.parse(body.expiresAtUtc) : NaN;
    if (
      typeof body?.accessToken !== "string" ||
      !body.accessToken.startsWith("cdt1.") ||
      (body.access !== "read" && body.access !== "write") ||
      Number.isNaN(expiresAt)
    ) {
      console.error("OAuth exchange unavailable: Core's answer has an unexpected shape");
      return { kind: "unavailable" };
    }

    const entry: CachedPass = {
      pass: body.accessToken,
      access: body.access,
      reuseUntil: expiresAt - REUSE_MARGIN_MS,
    };
    if (this.now() < entry.reuseUntil) this.remember(key, entry);
    return { kind: "pass", pass: entry.pass, access: entry.access };
  }

  /** Forget the pass for this token (the Customer API refused it, e.g. after Disconnect). */
  forget(token: string): void {
    this.cache.delete(cacheKey(token));
  }

  private remember(key: string, entry: CachedPass): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, entry);
  }
}

function cacheKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
