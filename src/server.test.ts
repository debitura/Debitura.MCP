import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "./server.js";
import { apiKeyAuth } from "./client.js";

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
      "complete_task",
      "create_case",
      "rate_partner",
      "send_case_message",
      "skip_partner_review",
      "upload_case_file",
    ]);
    assert.equal(byScheme.get("oauth2:read")?.length, 14);
    assert.equal(tools.length, 23);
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
