import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { apiKeyAuth, type CustomerApiClient } from "../client.js";
import { claimLinesSchema, validateClaimAmountAndAge } from "./claim-amount.js";
import { registerReadTools } from "./read.js";
import { registerWriteTools } from "./write.js";

describe("validateClaimAmountAndAge", () => {
  it("accepts claim lines without a top-level amount", () => {
    assert.equal(
      validateClaimAmountAndAge(
        { claimLines: [{ dueDate: "2025-01-15", amount: 423.42 }] },
        "create",
      ),
      undefined,
    );
  });

  it("rejects claim lines combined with another principal source", () => {
    assert.match(
      validateClaimAmountAndAge(
        {
          amountToRecover: 423.42,
          claimLines: [{ dueDate: "2025-01-15", amount: 423.42 }],
        },
        "create",
      ) ?? "",
      /cannot be combined/,
    );
  });

  it("allows a creation due date but rejects a preview due date with claim lines", () => {
    const input = {
      claimLines: [{ dueDate: "2025-01-15", amount: 423.42 }],
      dueDate: "2025-01-10",
    };

    assert.equal(validateClaimAmountAndAge(input, "create"), undefined);
    assert.match(validateClaimAmountAndAge(input, "preview") ?? "", /cannot combine/);
  });

  // BUG (since #21): 2049.99 * 100 is not a whole number in floating point, so valid invoices were refused.
  it("accepts whole cents and refuses fractions of a cent on claim lines", () => {
    const accepts = (amount: number) =>
      claimLinesSchema.safeParse([{ dueDate: "2025-01-15", amount }]).success;
    assert.deepEqual([0.07, 2049.99, 423.42].map(accepts), [true, true, true]);
    assert.deepEqual([0.001, 1000.005].map(accepts), [false, false]);
  });
});

describe("declaredCharges in preview_case and create_case", () => {
  type Request = { route: string; body: Record<string, unknown>; key?: string };
  const PREVIEW = { currencyCode: "EUR", debtorType: "Company", debtorCountryAlpha2: "DE" };
  const CREATE = {
    currencyCode: "EUR",
    date: "2026-03-01",
    debtor: { type: "Company", name: "Synthetic", address: "A 1", city: "B", countryAlpha2: "DE" },
  };

  async function call(
    name: "preview_case" | "create_case",
    args: Record<string, unknown>,
    answer: (attempt: number) => { data?: unknown; error?: unknown; status?: number } = () => ({
      data: {},
    }),
  ) {
    const requests: Request[] = [];
    const api = {
      POST: async (
        route: string,
        init: { body: Record<string, unknown>; headers?: Record<string, string> },
      ) => {
        // As on the wire: JSON drops the fields that are undefined.
        const body = JSON.parse(JSON.stringify(init.body));
        requests.push({ route, body, key: init.headers?.["Idempotency-Key"] });
        const { data, error, status = 200 } = answer(requests.length);
        return { data, error, response: { status } };
      },
    } as unknown as CustomerApiClient;
    const server = new McpServer({ name: "test", version: "1" });
    registerReadTools(server, api);
    registerWriteTools(server, api, apiKeyAuth("synthetic"));
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const base = name === "preview_case" ? PREVIEW : CREATE;
      const result = await client.callTool({ name, arguments: { ...base, ...args } });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return { requests, text, isError: result.isError === true };
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  // RULE (public API): the declaration reaches both routes as the user gave it, and is absent when not reported.
  it("sends the declaration unchanged and leaves it out when omitted", async () => {
    const lines = [{ dueDate: "2025-01-15", amount: 1000 }];
    for (const name of ["preview_case", "create_case"] as const) {
      for (const [args, expected] of [
        [{ amountToRecover: 1000 }, undefined],
        [{ amountToRecover: 1000, declaredCharges: { total: 80 } }, { total: 80 }],
        [
          { claimLines: lines, declaredCharges: { total: 80.1, interest: 50, reminderFees: 0 } },
          { total: 80.1, interest: 50, reminderFees: 0 },
        ],
      ] as const) {
        const { requests } = await call(name, args);
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0]!.body.declaredCharges, expected);
        assert.equal("declaredCharges" in requests[0]!.body, expected !== undefined);
      }
    }
  });

  // RULE (public API): nothing is rounded, dropped or guessed; a wrong shape never reaches the API.
  it("refuses wrong shapes and inexact cents before sending", async () => {
    for (const declaredCharges of [
      80,
      null,
      {},
      { total: 0 },
      { total: "80" },
      { total: 80.005 },
      { total: 2 ** 46 },
      { total: 80, interest: null },
      { total: 80, interest: -1 },
      { total: 80, lateFee: 3 },
    ]) {
      for (const name of ["preview_case", "create_case"] as const) {
        const result = await call(name, { amountToRecover: 1000, declaredCharges });
        const label = `${name} ${JSON.stringify(declaredCharges)}`;
        assert.equal(result.isError, true, label);
        assert.equal(result.requests.length, 0, label);
      }
    }
    const principal = await call("preview_case", {
      amountToRecover: 1000.005,
      declaredCharges: { total: 80 },
    });
    assert.match(principal.text, /amountToRecover must be in exact cents/);
    assert.equal(principal.requests.length, 0);
  });

  // RISK: someone narrows the unknown-outcome text → the assistant submits a second real case with a new key.
  it("keeps one key and says to look for the case when the outcome is unknown", async () => {
    const inProgress = { businessErrors: [{ type: "IdempotencyKeyInProgress", message: "Busy" }] };
    for (const [answer, attempts] of [
      [() => ({ status: 503 }), 3],
      [() => ({ status: 500 }), 1],
      [() => ({ status: 409, error: inProgress }), 1],
      [(attempt: number) => ({ status: attempt === 1 ? 503 : 401 }), 2],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        3,
      ],
    ] as const) {
      const args = { amountToRecover: 1000, creditorReference: "INV-1" };
      const { requests, text, isError } = await call("create_case", args, answer);
      assert.equal(isError, true);
      assert.equal(requests.length, attempts);
      assert.equal(new Set(requests.map((r) => r.key)).size, 1);
      assert.match(
        text,
        /may have been created\. Do NOT call create_case again[\s\S]*list_cases[\s\S]*creditorReference "INV-1"/,
      );
    }
    // A refusal of the request itself is definite, also on a retry.
    const refused = await call("create_case", { amountToRecover: 1000 }, (attempt) => ({
      status: attempt === 1 ? 503 : 422,
    }));
    assert.doesNotMatch(refused.text, /may have been created/);
  });
});
