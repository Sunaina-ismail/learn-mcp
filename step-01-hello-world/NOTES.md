Live MCP URL: `https://learn-mcp-step-01.sunaina-ismail.workers.dev/mcp`

# Step 01: Hello World — Notes

## What was built

A minimal, stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-01`) serving Streamable HTTP at `/mcp`.

- **Handler (`src/index.ts`):** Uses `createMcpHandler` from `agents/mcp/server` with `@modelcontextprotocol/server` (MCP SDK v2). `createMcpHandler` is created once at module level and receives a `createServer()` factory that builds a fresh `McpServer` and registers its tools on every incoming request.
- **Tools:**
  - `greet`: Takes a required `name` string and returns a greeting (both `content` text and `structuredContent`).
  - `get_time`: Takes an optional IANA `timezone` (defaults to `UTC`) and returns the formatted time and ISO timestamp, or a recoverable `isError: true` response if the timezone is invalid.
- **Why a factory per request matters:** If a single `McpServer` were created once at module scope and shared across requests, concurrent `tools/call` requests would overwrite or conflict on the server's active transport connection (`connect(transport)` rejects or mixes request contexts across concurrent calls). Creating a new `McpServer` inside the factory keeps every request isolated and stateless.

## How to run locally

From `step-01-hello-world/`:

```bash
npm install
npm run dev
```

The MCP endpoint listens at `http://localhost:8787/mcp`.

To inspect with the MCP Inspector in another terminal:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP** transport and connect to `http://localhost:8787/mcp`.

## How to type-check and test

```bash
npm run typecheck   # runs wrangler types && tsc
npm test            # runs Vitest inside workerd via @cloudflare/vitest-plugin
```

`test/index.test.ts` verifies:
1. `tools/list` returns `greet` and `get_time` at `/mcp`.
2. 20 concurrent `tools/call` requests to `greet` with different names each receive their own matching greeting.
3. `get_time` formats valid timezones (e.g., `Asia/Karachi`) and returns an `isError: true` result for invalid timezones.

## How to deploy

```bash
npx wrangler login
npm run deploy
```

After deploying, the live server endpoint is `https://learn-mcp-step-01.sunaina-ismail.workers.dev/mcp` for `claude.ai`, Claude Desktop, and ChatGPT.

## Reflection

- **Learned:** In Cloudflare Workers, `createMcpHandler` stays at the top level, while `createServer()` must create a new `McpServer` for every request so concurrent tool calls never mix up each other's data.
- **Hard:** Making sure I used the new `@modelcontextprotocol/server` (v2) package with Zod 4 `z.object(...)` schemas and proving the server stays stateless under load; running the 20 concurrent `greet` tests in Vitest and testing the live URL in Claude and ChatGPT confirmed everything worked.
- **Next on my own:** Read Step 02 (`Designing Good Tools`) and Chapter 17.2 in *The AI Agent Factory* to learn how tool descriptions, annotations, and Workers KV work together.
