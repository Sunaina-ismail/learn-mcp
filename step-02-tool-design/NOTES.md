Live MCP URL: `https://learn-mcp-step-02.sunaina-ismail.workers.dev/mcp`

# Step 02: Designing Good Tools — Notes

## What was built

Refactored the Step 1 server into a Stockroom customer account notes MCP server (`learn-mcp-step-02`) backed by Cloudflare Workers KV (`NOTES` namespace, ID `4553df0d6c3541fca86baf009167820d`).

- **Four focused tools (`src/index.ts`):**
  - `list_notes` (`readOnlyHint: true`): Lists note summaries (`id`, `customer`, `contact`, `category`, `priority`, `createdAt`) from KV key metadata without fetching full bodies, with optional `category` enum filter and bounded `limit` (1–50).
  - `get_note` (`readOnlyHint: true`): Fetches one full note by `note_<12 hex>` ID; returns a recoverable `isError: true` message pointing to `list_notes` / `create_note` if missing.
  - `create_note` (`readOnlyHint: false`, `destructiveHint: false`): Validates `customer`, optional `contact`, `category` enum, `priority` enum, and `content`, persists JSON + metadata to `env.NOTES`, and returns both a concise text summary and `structuredContent`.
  - `delete_note` (`destructiveHint: true`): Checks existence first, returns a recoverable `isError: true` error if not found, or deletes the note from KV.
- **Bad vs. good comparison:** [`src/bad-tool-example.ts`](src/bad-tool-example.ts) (deliberately flawed and not registered on the live server) and [`TOOL-DESIGN-COMPARISON.md`](TOOL-DESIGN-COMPARISON.md) contrast an overloaded, untyped, in-memory `manage_note` tool against the four-tool design.

## Why Workers KV instead of Worker memory

Cloudflare Workers run across many distributed isolates and can spin up new copies or recycle idle ones at any time. Storing notes in a module-level `Map` or array means a `create_note` call handled by isolate A would be invisible to `list_notes` or `get_note` handled by isolate B. Workers KV (`env.NOTES`) provides shared persistence readable from every copy of the Worker (eventually consistent up to ~60s across regions, which is acceptable for demo notes before moving business data to Neon Postgres in Step 5).

## How Claude and ChatGPT use annotations

- `readOnlyHint: true` tells clients that `list_notes` and `get_note` have no side effects so the host can auto-approve read calls smoothly.
- `destructiveHint: true` tells clients that `delete_note` permanently removes data so the host can surface a confirmation prompt before running it.
- `title` gives hosts a human-friendly label in approval dialogs and tool cards.

## How to run, test, and deploy

```bash
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest inside workerd via @cloudflare/vitest-plugin
npm run dev         # local Worker at http://localhost:8787/mcp
npm run deploy      # deploys learn-mcp-step-02
```

## Reflection

- **Learned:** Good MCP tool design means splitting actions into focused tools (`list_notes`, `get_note`, `create_note`, `delete_note`) with clear descriptions, strict Zod enums, `readOnlyHint`/`destructiveHint` annotations, and shared Workers KV storage so different Worker copies do not lose notes.
- **Hard:** Deciding the right tool split and helpful error messages—like keeping `list_notes` lightweight with KV metadata and returning clear `isError: true` hints when a note ID is missing; comparing the messy `manage_note` example in `TOOL-DESIGN-COMPARISON.md` and testing real prompts in Claude and ChatGPT confirmed the model picks the right tool every time.
- **Next on my own:** Read Step 03 (`Resources and Prompts`) and the MCP 2026-07-28 Resources and Prompts docs before adding resources and prompts to this notes server.
