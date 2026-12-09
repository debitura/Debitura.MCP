import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassExchange } from "./oauth.js";

// DEB-9577 — RULE (authz): how Core's exchange answer is read. A 200 is a pass,
// reused until 60 s before it expires; only Core's own `invalid_token` refusal means
// "sign in again"; every other failure is "unavailable" and nothing is cached.
describe("PassExchange", () => {
  const T0 = Date.parse("2026-12-09T10:00:00Z");
  const pass = (expiresAtUtc: string, access = "write") =>
    Response.json({ accessToken: "cdt1.abc.def", expiresAtUtc, creditorId: "c", access });

  function setup(respond: () => Response | Promise<Response>, exchangeKey: string | null = "mk") {
    let now = T0;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const exchange = new PassExchange({
      coreBaseUrl: "https://core.example.test",
      exchangeKey: exchangeKey ?? undefined,
      now: () => now,
      fetchFn: (async (url: URL, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return respond();
      }) as typeof fetch,
    });
    return { exchange, calls, advance: (ms: number) => (now += ms) };
  }

  it("caches a pass until 60 s before expiry, then swaps again", async () => {
    const { exchange, calls, advance } = setup(() => pass("2026-12-09T10:10:00Z", "read"));
    assert.deepEqual(await exchange.exchange("tok"), {
      kind: "pass",
      pass: "cdt1.abc.def",
      access: "read",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://core.example.test/oauth-connect/exchange");
    assert.equal((calls[0].init.headers as Record<string, string>).XApiKeyMcpExchange, "mk");
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { accessToken: "tok" });
    advance(8 * 60_000 + 59_000);
    await exchange.exchange("tok");
    assert.equal(calls.length, 1, "reused inside the window");
    advance(1_000);
    await exchange.exchange("tok");
    assert.equal(calls.length, 2, "swapped again 60 s before expiry");
    exchange.forget("tok");
    await exchange.exchange("tok");
    assert.equal(calls.length, 3, "forget drops the pass");
  });

  it("maps only Core's invalid_token to sign-in, everything else to unavailable, caching neither", async () => {
    const rows: Array<[string, () => Response | Promise<Response>, string]> = [
      [
        "invalid_token",
        () => Response.json({ error: "invalid_token" }, { status: 401 }),
        "invalid",
      ],
      [
        "401 without invalid_token (wrong machine key)",
        () => new Response("", { status: 401 }),
        "unavailable",
      ],
      ["404 (Core switch off)", () => new Response("", { status: 404 }), "unavailable"],
      ["500", () => new Response("", { status: 500 }), "unavailable"],
      ["network error", () => Promise.reject(new TypeError("fetch failed")), "unavailable"],
      [
        "200 without a cdt1. pass",
        () =>
          Response.json({ accessToken: "x", access: "read", expiresAtUtc: "2026-12-09T10:10:00Z" }),
        "unavailable",
      ],
      ["200 with an unknown access", () => pass("2026-12-09T10:10:00Z", "admin"), "unavailable"],
    ];
    for (const [name, respond, expected] of rows) {
      const { exchange, calls } = setup(respond);
      assert.equal((await exchange.exchange("tok")).kind, expected, name);
      await exchange.exchange("tok");
      assert.equal(calls.length, 2, `${name}: not cached`);
    }
    const { exchange, calls } = setup(() => pass("2026-12-09T10:10:00Z"), null);
    assert.equal((await exchange.exchange("tok")).kind, "unavailable", "no exchange key");
    assert.equal(calls.length, 0);
  });
});
