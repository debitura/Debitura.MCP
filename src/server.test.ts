import { describe, it } from "node:test";
import assert from "node:assert/strict";
import createClient from "openapi-fetch";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "./server.js";
import { apiKeyAuth, type CustomerApiClient } from "./client.js";
import type { paths } from "./generated/customer-api.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";

// DEB-9577 — RULE (external contract): with OAuth sign-in on, every tool in the raw
// tools/list result carries `securitySchemes` at the top level and in `_meta`
// (ChatGPT reads the top level; McpServer drops unknown fields, so the server adds
// it). With it off, tools/list is unchanged. Read raw: the SDK client strips the field.
type Tool = {
  name: string;
  securitySchemes?: Array<{ type: string; scopes?: string[] }>;
  annotations?: Record<string, unknown>;
  _meta?: { securitySchemes?: Array<{ type: string; scopes?: string[] }> };
};

describe("tools/list securitySchemes", () => {
  async function rawTools(oauth: boolean) {
    const server = buildServer(apiKeyAuth("synthetic"), { client: "test", oauth });
    const client = new Client({ name: "schemes-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.request({ method: "tools/list", params: {} }, z.any());
      return result.tools as Tool[];
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  it("declares noauth, oauth2 read and oauth2 write per tool when on", async () => {
    const tools = await rawTools(true);
    const byScheme = new Map<string, string[]>();
    for (const tool of tools) {
      assert.deepEqual(tool._meta?.securitySchemes, tool.securitySchemes, tool.name);
      const s = tool.securitySchemes?.[0];
      const label = s?.type === "noauth" ? "noauth" : `${s?.type}:${s?.scopes?.join(" ")}`;
      byScheme.set(label, [...(byScheme.get(label) ?? []), tool.name]);
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
        assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint}`);
      }
    }
    assert.deepEqual(byScheme.get("noauth")?.sort(), [
      "check_coverage",
      "explain_process",
      "start_case_link",
    ]);
    assert.deepEqual(byScheme.get("oauth2:write")?.sort(), [
      "answer_validation_request",
      "close_case",
      "complete_task",
      "create_case",
      "decide_quote",
      "rate_partner",
      "send_case_message",
      "skip_partner_review",
      "upload_case_file",
    ]);
    assert.ok(byScheme.get("oauth2:read")?.includes("get_contract_status"));
    assert.ok(byScheme.get("oauth2:read")?.includes("list_case_quotes"));
    assert.equal(byScheme.get("oauth2:read")?.length, 17);
    assert.equal(tools.length, 29);
  });

  it("leaves tools/list as before when off", async () => {
    const tools = await rawTools(false);
    assert.ok(tools.every((t) => !("securitySchemes" in t)));
    assert.ok(
      tools
        .filter((t) => t._meta?.securitySchemes)
        .every((t) => t._meta?.securitySchemes?.[0]?.type === "noauth"),
    );
  });
});

// RULE (customer write): only the reviewed draft and credential can use the write key.
it("binds a validation review to its payload and connection, and reuses the submit key", async () => {
  const keys: string[] = [];
  const api = {
    POST: async (_route: string, input: { params: { header: { "Idempotency-Key": string } } }) => {
      keys.push(input.params.header["Idempotency-Key"]);
      return { data: { responseId: "synthetic-response", replayed: keys.length > 1 } };
    },
  } as unknown as CustomerApiClient;
  const draft = {
    caseId: "7b976753-d5ef-49e3-8ae6-c27d2fe98672",
    expectedRunId: "b3ce395b-a848-4c36-b19b-e67d29b7a9cf",
    userEmail: "fixture@example.invalid",
    explanations: [{ resolutionArea: "DescribeClaim", body: "Synthetic answer" }],
  };

  async function call(apiKey: string, args: Record<string, unknown>) {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerWriteTools(server, api, apiKeyAuth(apiKey));
    const client = new Client({ name: "test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      return await client.callTool({ name: "answer_validation_request", arguments: args });
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  const review = await call("first", draft);
  const reviewKey = JSON.parse((review.content as Array<{ text: string }>)[0]!.text)
    .reviewKey as string;
  const confirmed = { ...draft, reviewKey, confirmed: true };
  assert.equal((await call("second", confirmed)).isError, true);
  assert.equal(
    (await call("first", { ...confirmed, userEmail: "another@example.invalid" })).isError,
    true,
  );
  assert.equal(keys.length, 0);
  assert.ok(!(await call("first", confirmed)).isError);
  assert.ok(!(await call("first", confirmed)).isError);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

// RULE (DEB-9709, Lars 2026-12-17): until the Withdrawal Fee launches, close_case offers only the free withdrawal.
// A closure-request path becomes the portal link and no fee figure reaches the assistant.
it("close_case sends closure requests to the portal and passes no fee figures", async () => {
  const posted: string[] = [];
  const preview = (path: string) => ({
    path,
    portalUrl: path === "portal" ? "https://app.example.invalid/case" : null,
    consent:
      path === "withdraw"
        ? "Withdraw now"
        : "I accept a Withdrawal Fee of up to 100.00 EUR excl. VAT",
    message: "Withdrawal Fee: up to 100.00 EUR",
    feeLine: "Withdrawal Fee: up to 100.00 EUR",
    feeCeiling: 100,
    alreadyEarned: 0,
    previewVersion: "AB12",
    currencyCode: "EUR",
  });
  let path = "request";
  const api = {
    POST: async (route: string) => {
      posted.push(route);
      return route.endsWith("/preview")
        ? { data: preview(path) }
        : { data: { status: "closed", closedAt: "2026-12-17T10:00:00Z" } };
    },
  } as unknown as CustomerApiClient;
  async function call(args: Record<string, unknown>) {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerWriteTools(server, api, apiKeyAuth("synthetic"));
    const client = new Client({ name: "test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({ name: "close_case", arguments: args });
      return (result.content as Array<{ text: string }>)[0]!.text;
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }
  const base = {
    caseId: "7b976753-d5ef-49e3-8ae6-c27d2fe98672",
    userEmail: "fixture@example.invalid",
  };

  const onRequest = await call(base);
  assert.equal(JSON.parse(onRequest).path, "portal");
  assert.doesNotMatch(onRequest, /Withdrawal Fee|feeCeiling|alreadyEarned|feeLine/);

  path = "withdraw";
  const review = JSON.parse(await call(base));
  assert.equal(review.status, "confirmation_required");
  assert.equal(review.consent, "Withdraw now");
  assert.equal(review.feeCeiling, undefined);
  await call({ ...base, reviewKey: review.reviewKey, confirmed: true });
  assert.ok(posted.includes("/cases/{id}/withdraw"));
  assert.ok(!posted.includes("/cases/{id}/closure-requests"));
});

// BUG (found 2026-12-30, live since get_case shipped): "2026/001" in the path answered 404 for an existing case.
it("get_case sends the creditor's own reference as a query value", async () => {
  const urls: string[] = [];
  const api = createClient<paths>({
    baseUrl: "https://api.example.invalid",
    fetch: async (request) => {
      urls.push(request.url);
      return Response.json({ id: "synthetic" });
    },
  });
  const server = new McpServer({ name: "test", version: "1.0.0" });
  registerReadTools(server, api);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    await client.callTool({ name: "get_case", arguments: { creditorReference: "2026/001" } });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
  assert.deepEqual(urls, [
    "https://api.example.invalid/cases/by-creditor-reference?creditorReference=2026%2F001",
  ]);
});
