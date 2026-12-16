# Debitura MCP Server

[![License: MIT](https://img.shields.io/badge/License-MIT-1f6feb.svg)](./LICENSE)
[![Model Context Protocol](https://img.shields.io/badge/MCP-Streamable_HTTP-000000.svg)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![Docs](https://img.shields.io/badge/Docs-docs.debitura.com-0b7285.svg)](https://docs.debitura.com)

**The MCP server for cross-border B2B debt collection.** Connect Claude or any
MCP-compatible assistant to [Debitura](https://www.debitura.com) and manage international debt
recovery from your AI assistant: check coverage and pricing, follow your cases, read partner
conversations and submit new collection cases. Vetted local collection partners in 180 countries
handle the cases, and you only pay when money is recovered.

- **Endpoint:** `https://mcp.debitura.com/mcp` (streamable HTTP)
- **Sign in with Debitura (OAuth):** in Claude and Claude Code, add the endpoint URL and sign in
  when your assistant asks. No API key needed.
- **Or use an API key:** in any other client that can send a request header, send your Debitura
  API key in the `XApiKey` header
  (or `Authorization: Bearer <key>`). Create one at
  [app.debitura.com → API key](https://app.debitura.com/CreditorApiKey).
- **No sign-in needed** for coverage, how collection works and the link to start a case.
- **Connector page:** [debitura.com/integration/mcp-server](https://www.debitura.com/integration/mcp-server)
- **API docs:** [docs.debitura.com](https://docs.debitura.com) (the Customer API these tools use)

## Tools

19 tools. Three work without signing in; the other 16 act on your Debitura account.

### No sign-in needed

| Tool              | What it does                                                                           |
| ----------------- | -------------------------------------------------------------------------------------- |
| `check_coverage`  | Whether Debitura can collect in a country, the minimum claim and the general fee range |
| `explain_process` | What happens step by step when a claim in a given country is sent to Debitura          |
| `start_case_link` | A Debitura sign-up link prefilled with the claim's country, amount and currency        |

### Read

| Tool                       | What it does                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `ping`                     | Test the connection — "✓ Connected as {your company}"                                  |
| `list_cases`               | List your collection cases (paging, status filter, sorting)                            |
| `get_case`                 | Fetch one case by ID, your own reference, or Debitura case reference                   |
| `get_case_activity`        | Case timeline — what has happened so far (returns `{ items, currentEngagementPhase }`) |
| `get_case_messages`        | Read the chat with the collection partner                                              |
| `get_case_payments`        | Money recovered on a case                                                              |
| `get_contract_status`      | Account agreement status and one link for an administrator to sign pending contracts   |
| `get_case_contract_status` | Which contracts are signed / blocking a case                                           |
| `get_case_tasks`           | Open tasks (action-items) for one case                                                 |
| `list_case_files`          | List documents attached to a case, with time-limited download URLs                     |
| `get_account_summary`      | Case counts per lifecycle stage — a quick portfolio overview                           |
| `list_tasks`               | Every open task (action-item) across your account, with solutionUrl + resolving action |
| `preview_case`             | Pricing + eligibility dry-run before submitting (nothing persisted)                    |
| `list_team_members`        | Your team — used to attribute messages and assign case owners                          |

### Write

| Tool                | What it does                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_case`       | Submit a collection case. Instructs the assistant to preview first and get explicit user confirmation, then submits idempotently (auto `Idempotency-Key`, safe retries, no duplicate cases) |
| `upload_case_file`  | Attach documents to a case (invoice copies, contracts — max 25 MB)                                                                                                                          |
| `send_case_message` | Message the collection partner on a case, attributed to a named team member                                                                                                                 |

Every tool carries MCP annotations (`readOnlyHint` / `destructiveHint`); the write tools are marked
destructive. `create_case` is a legal/financial action: its tool description tells the assistant to
run `preview_case` and get the user's explicit confirmation before submitting. Whether your MCP
client also asks before running a tool depends on the client and its settings.

## Distribution

Debitura runs this MCP server as a **hosted service** at `https://mcp.debitura.com/mcp`. That is the
only supported way to use it — point any MCP client at the endpoint and sign in, or send your
Debitura API key (see [Connect](#connect) below). There is **no published npm package**: the
`@debitura/mcp-server` package is private (`"private": true`) and is not distributed on the npm
registry. The source is published so you can audit it and, if you wish, run your own copy (see
[Self-hosting / development](#self-hosting--development)) — but normal usage is the hosted endpoint.

## Connect

### Claude (web / desktop)

Settings → Connectors → **Add custom connector** → URL `https://mcp.debitura.com/mcp` → **Connect**.
The first time a tool needs your account, Claude opens the Debitura sign-in. Sign in as a company
admin and choose the company the connection is for. No API key is needed.

### Claude Code

```bash
claude mcp add --transport http debitura https://mcp.debitura.com/mcp
```

Then run `/mcp` in Claude Code, pick `debitura` and sign in to Debitura in the browser. To use an
API key instead, add `--header "XApiKey: YOUR_API_KEY"` to the command.

### Cursor

Sign-in with Debitura is not available in Cursor; use an API key. Add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "debitura": {
      "url": "https://mcp.debitura.com/mcp",
      "headers": { "XApiKey": "YOUR_API_KEY" }
    }
  }
}
```

### VS Code (GitHub Copilot)

Sign-in with Debitura is not available in VS Code; use an API key:

```bash
code --add-mcp '{"name":"debitura","type":"http","url":"https://mcp.debitura.com/mcp","headers":{"XApiKey":"YOUR_API_KEY"}}'
```

### Other clients

Any MCP client that can send a request header works with an API key in `XApiKey`. Clients that
can only start local servers can use the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote)
bridge:

```json
{
  "mcpServers": {
    "debitura": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.debitura.com/mcp", "--header", "XApiKey:${DEBITURA_KEY}"],
      "env": { "DEBITURA_KEY": "YOUR_API_KEY" }
    }
  }
}
```

### Verify

Ask your assistant: _"Ping Debitura"_ → you should see `✓ Connected as {your company}`.

## Example prompts

- _"Can Debitura collect a debt in Brazil, and what would it cost?"_
- _"What's the status of my Debitura cases? Anything that needs my attention?"_
- _"What would it cost to collect a €12,000 B2B debt in Germany?"_
- _"Any new messages from collection partners this week?"_
- _"Submit a collection case against Acme GmbH in Berlin for invoice 2026-014, €8,400, due 1 March."_

## Security

- **Sign-in with Debitura (OAuth).** Your assistant gets a token for `https://mcp.debitura.com/mcp`
  only, for one company you chose at sign-in. The server never forwards that token: it exchanges
  it with Debitura for a short-lived Customer API pass. The server's protected-resource metadata is
  at `https://mcp.debitura.com/.well-known/oauth-protected-resource/mcp`; the sign-in server's
  metadata is at `https://auth.debitura.com/.well-known/oauth-authorization-server`.
- **API key.** With an API key, the `XApiKey` header is the tenant boundary: each request creates a
  fresh MCP server bound to that key, which is passed straight through to the Debitura Customer
  API.
- **Stateless.** The MCP server writes no keys, tokens or case data to disk or a database. A
  Customer API pass is kept in memory until shortly before it expires.
- **Transport.** The hosted endpoint is served over HTTPS through Cloudflare.
- **Rate limits.** Tool calls are forwarded to the Debitura Customer API, so the Customer API's
  [rate limits](https://docs.debitura.com/developer-concepts/rate-limiting) apply to your account.
  Some tools make several Customer API calls per invocation (e.g. `get_account_summary` queries one
  count per lifecycle stage), and each call counts.
- **Vulnerability reports:** see [SECURITY.md](./SECURITY.md).

## Self-hosting / development

The supported way to use Debitura's MCP is the hosted endpoint above. The steps below are for
**local development / auditing** of this repository only.

```bash
npm install
npm run dev          # starts on :3000, POST /mcp
```

| Env var                 | Default                             | Purpose                                                                   |
| ----------------------- | ----------------------------------- | ------------------------------------------------------------------------- |
| `PORT`                  | `3000`                              | Listen port                                                               |
| `DEBITURA_API_BASE_URL` | `https://customer-api.debitura.com` | Point at `https://testcustomer-api.debitura.com` for the test environment |

See [`.env.example`](./.env.example) for a starter env file.

```bash
npm run build && npm start        # production-style local run
docker build -t debitura-mcp . && docker run -p 3000:3000 debitura-mcp
```

> **Deployment note:** the hosted service deploys the built app as a **zip to Azure App Service**
> (see `.github/workflows/deploy.yml`) — it does **not** run the Docker image in production. The
> `Dockerfile` is provided for local/self-hosted use.

### E2E tests

Checks the full tool list and runs the account tools against the test environment, all except
`list_case_files` and `get_account_summary` (creates only tagged `isTest` cases and deletes them):

```bash
DEBITURA_API_BASE_URL=https://testcustomer-api.debitura.com npm run dev   # terminal 1
DEBITURA_TEST_API_KEY=<test key> MCP_URL=http://localhost:3000/mcp npx tsx scripts/e2e.ts
```

### Regenerating API types

Types and the HTTP client are generated from the Customer API's OpenAPI spec
(`openapi/customer-api.json`) via `openapi-typescript` — the curated tool layer on top is
hand-written:

```bash
npm run fetch:spec   # pull latest spec + regenerate src/generated/customer-api.d.ts
```

### Releasing a new version

The version lives in **`package.json`** (`config.ts` and `client.ts` derive from it). When bumping
it, also update **`server.json`** — its `version` field is independent and must match the published
registry listing. (`smithery.yaml` has no version field; Smithery picks up the package version
automatically.)

When **adding or removing a tool**, also update the tool catalog above and the `tools/list`
assertion in `scripts/e2e.ts` (it asserts the exact registered tool set).

## About Debitura

Debitura is a B2B cross-border debt collection platform covering 180 countries. Creditors submit
unpaid invoices to business customers abroad; vetted local collection partners in the debtor's
country recover them, on a no-cure-no-pay basis. Learn more at [debitura.com](https://www.debitura.com) · API docs at
[docs.debitura.com](https://docs.debitura.com).
