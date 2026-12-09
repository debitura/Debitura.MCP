import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isKeylessRequest,
  classifyCredential,
  gateStep,
  refusal,
  callsWriteTool,
} from "./auth-gate.js";

/**
 * Locks the API-key gate's exempt-method contract (DEB-4904). A keyless request
 * may proceed ONLY when every JSON-RPC message in the body is a discovery/
 * handshake method; anything else (notably tools/call) must still require a key.
 */
describe("isKeylessRequest", () => {
  const init = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {},
  };
  const toolsCall = {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "ping", arguments: {} },
  };

  it("exempts each discovery/handshake method", () => {
    for (const method of [
      "initialize",
      "notifications/initialized",
      "ping",
      "tools/list",
      "prompts/list",
      "resources/list",
      "resources/templates/list",
    ]) {
      assert.equal(
        isKeylessRequest({ jsonrpc: "2.0", id: 1, method }),
        true,
        `${method} should be exempt`,
      );
    }
  });

  it("requires a key for tools/call", () => {
    assert.equal(isKeylessRequest(toolsCall), false);
  });

  it("requires a key for any non-exempt / unknown method", () => {
    assert.equal(isKeylessRequest({ jsonrpc: "2.0", id: 1, method: "tools/unknown" }), false);
  });

  it("exempts a batch only when every element is exempt", () => {
    assert.equal(isKeylessRequest([init, { ...init, id: 2 }]), true);
  });

  it("requires a key for a mixed batch (any non-exempt element)", () => {
    assert.equal(isKeylessRequest([init, toolsCall]), false);
  });

  // DEB-9129: the three open tools answer without a key; nothing else does.
  const openCall = (name: unknown) => ({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name, arguments: { country: "DE" } },
  });

  it("exempts tools/call of exactly the open tools, alone or batched", () => {
    for (const name of ["check_coverage", "explain_process", "start_case_link"]) {
      assert.equal(isKeylessRequest(openCall(name)), true, `${name} should be open`);
    }
    assert.equal(isKeylessRequest([init, openCall("check_coverage")]), true);
  });

  it("requires a key for keyed, unknown or near-miss tool names", () => {
    for (const name of [
      "create_case",
      "list_cases",
      "Check_Coverage",
      "check_coverage ",
      "check",
      42,
      undefined,
    ]) {
      assert.equal(isKeylessRequest(openCall(name)), false, `${String(name)} should need a key`);
    }
    assert.equal(isKeylessRequest([openCall("check_coverage"), openCall("list_cases")]), false);
  });

  it("requires a key for an empty array (no method to vouch for it)", () => {
    assert.equal(isKeylessRequest([]), false);
  });

  it("requires a key for malformed / non-method bodies", () => {
    assert.equal(isKeylessRequest({}), false);
    assert.equal(isKeylessRequest(null), false);
    assert.equal(isKeylessRequest(undefined), false);
    assert.equal(isKeylessRequest("initialize"), false);
    assert.equal(isKeylessRequest({ method: 42 }), false);
  });
});

// DEB-9577 — RULE (authz): which credential a request carries. A 30-character
// [A-Za-z0-9_-] Bearer is an API key (every Core key has that shape); with OAuth
// sign-in on, any other Bearer is an OAuth token; with it off, every Bearer is a key.
describe("classifyCredential", () => {
  const key30 = "Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-";
  const cases: Array<[string, Record<string, string>, boolean, unknown]> = [
    ["XApiKey header", { xapikey: " k " }, true, { kind: "key", key: "k" }],
    ["X-Api-Key header", { "x-api-key": "k" }, true, { kind: "key", key: "k" }],
    [
      "header wins over Bearer",
      { xapikey: "k", authorization: "Bearer tok.en" },
      true,
      { kind: "key", key: "k" },
    ],
    ["30-char Bearer key", { authorization: `Bearer ${key30}` }, true, { kind: "key", key: key30 }],
    [
      "29-char Bearer",
      { authorization: `Bearer ${key30.slice(1)}` },
      true,
      { kind: "oauth", token: key30.slice(1) },
    ],
    [
      "31-char Bearer",
      { authorization: `Bearer ${key30}A` },
      true,
      { kind: "oauth", token: `${key30}A` },
    ],
    [
      "30 chars with a dot",
      { authorization: `Bearer ${key30.slice(1)}.` },
      true,
      { kind: "oauth", token: `${key30.slice(1)}.` },
    ],
    [
      "any Bearer with OAuth off",
      { authorization: "bearer tok.en" },
      false,
      { kind: "key", key: "tok.en" },
    ],
    ["empty Bearer", { authorization: "Bearer   " }, true, { kind: "none" }],
    ["nothing", {}, true, { kind: "none" }],
  ];
  for (const [name, headers, enabled, expected] of cases) {
    it(name, () => assert.deepEqual(classifyCredential(headers, enabled), expected));
  }
});

// DEB-9577 — RULE (authz): the gate. Keys and keyless requests pass as before; with
// OAuth off a keyed call gets the old plain 401; with it on, no credential gets the
// sign-in response (401 + challenge + `_meta` body), an OAuth token is swapped, and a
// read connection calling a write tool gets 403 insufficient_scope.
describe("gate (DEB-9577)", () => {
  const call = (name: string, id: unknown = 7) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {} },
  });
  const oauth = { kind: "oauth", token: "t" } as const;
  const none = { kind: "none" } as const;
  const resource = "https://mcp.example.test/mcp";

  it("chooses the step per credential, body and switch", () => {
    const rows: Array<[unknown, unknown, boolean, string]> = [
      [{ kind: "key", key: "k" }, call("list_cases"), true, "key"],
      [none, call("check_coverage"), true, "keyless"],
      [oauth, { jsonrpc: "2.0", id: 1, method: "tools/list" }, true, "keyless"],
      [none, call("list_cases"), false, "legacy-refusal"],
      [none, call("list_cases"), true, "sign-in"],
      [none, [call("check_coverage"), call("list_cases")], true, "sign-in"],
      [oauth, call("list_cases"), true, "swap"],
    ];
    for (const [credential, body, enabled, expected] of rows) {
      assert.equal(
        gateStep(credential as never, body, enabled).kind,
        expected,
        JSON.stringify(body),
      );
    }
  });

  it("answers sign-in with 401, the challenge in the header and in _meta, scope by tool", () => {
    const read = refusal("sign-in", call("list_cases"), resource);
    assert.equal(read.status, 401);
    assert.equal(
      read.challenge,
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", scope="read", error="invalid_token", error_description="Sign in to Debitura to use this tool."',
    );
    assert.deepEqual(read.body, {
      jsonrpc: "2.0",
      id: 7,
      result: {
        isError: true,
        content: [{ type: "text", text: "Sign in to Debitura to use this tool." }],
        _meta: { "mcp/www_authenticate": [read.challenge] },
      },
    });
    const batch = refusal("sign-in", [call("list_cases", 1), call("create_case", "b")], resource);
    assert.match(batch.challenge, /scope="read write"/);
    assert.deepEqual(
      (batch.body as Array<{ id: unknown }>).map((m) => m.id),
      [1, "b"],
    );
  });

  it("refuses a read connection on any write tool with 403 insufficient_scope", () => {
    assert.equal(callsWriteTool(call("list_cases")), false);
    for (const tool of ["create_case", "upload_case_file", "send_case_message"]) {
      assert.equal(callsWriteTool([call("get_case"), call(tool)]), true, tool);
    }
    const r = refusal("read-only", call("create_case"), resource);
    assert.equal(r.status, 403);
    assert.match(r.challenge, /error="insufficient_scope"/);
    assert.match(r.challenge, /scope="read write"/);
  });
});
