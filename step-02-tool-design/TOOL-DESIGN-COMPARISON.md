# Tool Design Comparison: Bad vs. Good

Comparing the deliberately flawed example in [`src/bad-tool-example.ts`](src/bad-tool-example.ts) against the production notes toolset in [`src/index.ts`](src/index.ts).

| Dimension | Bad (`manage_note` in `bad-tool-example.ts`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note` in `src/index.ts`) |
| --- | --- | --- |
| **Granularity & Naming** | One overloaded tool `manage_note` mixes read, create, and delete actions. Hosts cannot auto-approve reads separately from deletes. | Four focused tools (`list_notes`, `get_note`, `create_note`, `delete_note`) with clear verb-noun names. |
| **Descriptions** | `"Handle notes."` tells the model nothing about allowed actions, expected format, or when to use another tool. | Every description explains what the tool does, what it returns, and which sibling tool to call instead (e.g. `list_notes` points to `get_note` for full body text). |
| **Input Schemas** | `action: z.string()`, `payload: z.any().optional()`, no descriptions, no length caps, no ID format check. The model has to guess valid values. | Tight Zod schemas with `z.enum(...)` (`category`, `priority`), regex-validated `note_<12 hex>` IDs, `.min()`/`.max()` bounds, defaults, and `.describe()` on every field. |
| **Annotations** | None provided; the host assumes worst-case side effects and prompts the user on every read. | `list_notes` and `get_note` set `readOnlyHint: true`; `delete_note` sets `destructiveHint: true`; every tool sets `title` and `openWorldHint: false`. |
| **Return Shapes** | Returns `"ok"` or `"done"` without the created ID or structured JSON. The model cannot reference the note in follow-up calls. | Returns both a concise human-readable `content` summary and typed `structuredContent` matching `outputSchema` (including the generated `note_...` ID). |
| **Error Handling** | `throw new Error("missing")` produces an opaque failure with no recovery hint. | Missing notes return `{ isError: true }` with clear next steps (e.g., `"Call list_notes to see available note IDs"`). |
| **State & Persistence** | `new Map()` in module scope vanishes across Cloudflare Worker isolates or restarts. | Stored in Cloudflare Workers KV (`env.NOTES`), shared across all Worker copies. |
