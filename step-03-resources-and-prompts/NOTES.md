Live MCP URL: `https://learn-mcp-step-03.sunaina-ismail.workers.dev/mcp`

# Step 03: Resources and Prompts — Notes

## What was built

Extended the Stockroom account notes server (`learn-mcp-step-03`) so notes are reachable through all three MCP primitives while sharing the same Workers KV (`NOTES`) store:

- **Tools (model-controlled):** `list_notes`, `get_note`, `create_note`, and `delete_note`.
- **Resources (application/user-controlled):** `note://{id}` resource template (`resources/list`, `resources/templates/list`, `resources/read`, and ID completion), returning each note as `text/plain`. `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`.
- **Prompt (user-controlled):** `summarize_notes` with an optional `tag` argument, generating user-role instructions telling the model to inspect attached `note://` resources and call `list_notes` / `get_note` to summarize action items.

## Why `resourcesChanged()` only reaches clients on the same handler

`createMcpHandler` uses an in-memory `ServerEventBus` inside a single Cloudflare Worker isolate. Sending `mcpHandler.notify.resourcesChanged()` publishes `notifications/resources/list_changed` only to clients holding an open `subscriptions/listen` stream on that same isolate/handler instance. Across distributed Cloudflare Workers isolates, another isolate won't see that in-memory event—which is fine in Step 3 because clients can still call `resources/list` on demand (and cross-isolate state/events arrive in Steps 11–15).

## Why MCP Prompts are rarely used today vs. Skills over MCP (Step 10)

| Aspect | MCP Prompts (this step) | Skills over MCP (Step 10) |
| --- | --- | --- |
| **Who picks it** | The **user** must manually pick a slash command or menu item. | The **model** decides when to load the skill based on the user's intent. |
| **When it loads** | Only when explicitly triggered by the user. | Progressive disclosure: short metadata is visible upfront and full instructions (`skill://` resource) load only when needed. |
| **Client support** | Inconsistent across hosts; some clients barely surface MCP prompts in the UI. | Built on standard `skill://` resources and tools, working cleanly across agentic hosts. |

## Feature review: Tool, Resource, or Prompt?

| Feature | Current primitive | Why it belongs here | Should anything move? |
| --- | --- | --- | --- |
| `create_note` / `delete_note` | **Tool** | Mutates KV state; requires model-supplied parameters and tool safety annotations (`destructiveHint`). | Keep as tools. |
| `list_notes` / `get_note` | **Tool** | Model-driven search/filtering (`category`, `limit`) and on-demand reading during reasoning. | Keep as tools so models work even in clients without resource pickers. |
| `note://{id}` | **Resource template** | Read-only account context with a stable URI that a rep or host app can explicitly attach to a chat. | Keep as a resource (mirrors `ui://` and `skill://` in later steps). |
| `summarize_notes` | **Prompt** | Repeatable manager workflow ("weekly summary") triggered intentionally by a person. | Candidate to migrate to a **Skill** in Step 10 so the model can invoke the summarization playbook automatically when asked. |

## Client support & testing (Claude, ChatGPT, and MCP Inspector)

- **Claude (`claude.ai` / Claude Desktop):** Supports attaching `note://` resources and running the `summarize_notes` prompt from the chat `+` menu (`claude.png` shows `Karachi Foods (pricing)` attached as a resource, `summarize_notes` triggered, and `list_notes` / `get_note` executed).
- **ChatGPT (custom MCP server):** Verified working (`chatgpt.png`). ChatGPT exposes the server's tools (`list_notes`, `get_note`, `create_note`, `delete_note`) cleanly in chat, while its custom MCP UI does not currently expose a separate resource/prompt picker; `resources/list`, `resources/templates/list`, `resources/read`, and `prompts/get` are verified in Claude (`claude.png`), the Vitest `workerd` suite, and live `/mcp` probes (and can also be inspected interactively via `npx @modelcontextprotocol/inspector`).

## How to run, test, and deploy

```bash
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest inside workerd via @cloudflare/vitest-plugin
npm run dev         # local Worker at http://localhost:8787/mcp
npm run deploy      # deploys learn-mcp-step-03
```

## Reflection

- **Learned:** In MCP, the three primitives have different owners: the model chooses tools, the user or host app attaches resources (`note://{id}`), and the user triggers prompts (`summarize_notes`)—and while prompts are rarely used compared to Skills over MCP in Step 10, resources are essential for `ui://` and `skill://`.
- **Hard:** Understanding why `mcpHandler.notify.resourcesChanged()` only reaches clients on the same Worker isolate and handling clients like ChatGPT that do not show a resource or prompt picker yet; checking live `resources/list` and `prompts/list` responses and keeping the notes tools as a fallback made it work across both clients.
- **Next on my own:** Read Step 04 (`Adding Authorization with Better Auth and D1`) and the Better Auth organization plugin docs before reviewing OAuth sign-in and per-company data scoping.
