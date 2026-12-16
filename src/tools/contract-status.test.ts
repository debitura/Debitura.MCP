import { it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerReadTools } from "./read.js";
import type { CustomerApiClient } from "../client.js";

it("get_contract_status shares the handoff but never the signed document", async () => {
  const status = {
    signed: true,
    requiresResigning: false,
    combinedSigningUrl: "https://example.test/sign",
  };
  const server = new McpServer({ name: "test", version: "1" });
  registerReadTools(server, {
    GET: async () => ({ data: { ...status, termsUrl: "https://example.test/private.pdf" } }),
  } as unknown as CustomerApiClient);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const result = await client.callTool({ name: "get_contract_status", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(status, null, 2) }]);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});
