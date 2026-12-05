import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

/**
 * ANTI-PATTERN EXAMPLE ONLY (not registered on the live server).
 *
 * Demonstrates common MCP tool-design mistakes:
 * 1. Stores state in module-scope memory, which disappears across Worker isolates.
 * 2. Combines read and write operations into one vague tool ("manage_note").
 * 3. Uses loose schemas (`z.string()`, `z.any()`) with no descriptions or enums.
 * 4. Omits tool annotations (`readOnlyHint`, `destructiveHint`, `title`).
 * 5. Returns unstructured raw text or throws exceptions instead of recoverable errors.
 */
const inMemoryNotes = new Map<string, string>();

export function registerBadToolExample(server: McpServer): void {
  server.registerTool(
    "manage_note",
    {
      // Anti-pattern: vague description gives the model no guidance on actions or inputs.
      description: "Handle notes.",
      // Anti-pattern: loose schema allows arbitrary actions, missing fields, and invalid types.
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        payload: z.any().optional(),
      }),
      // Anti-pattern: missing annotations and outputSchema.
    },
    async ({ action, id, payload }) => {
      if (action === "add") {
        const noteId = String(Date.now());
        inMemoryNotes.set(noteId, String(payload ?? ""));
        // Anti-pattern: bare confirmation without ID or structuredContent.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "get") {
        const value = id ? inMemoryNotes.get(id) : undefined;
        if (!value) {
          // Anti-pattern: throws an opaque exception instead of returning a recoverable MCP error.
          throw new Error("missing");
        }
        return { content: [{ type: "text", text: value }] };
      }

      if (action === "remove" && id) {
        inMemoryNotes.delete(id);
        return { content: [{ type: "text", text: "done" }] };
      }

      throw new Error("bad action");
    },
  );
}
