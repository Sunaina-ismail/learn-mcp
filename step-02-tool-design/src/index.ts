import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import * as z from "zod";

const NOTE_PREFIX = "note:";
const MAX_LIST_LIMIT = 50;

const NoteCategory = z.enum([
  "follow_up",
  "pricing",
  "order",
  "issue",
  "general",
]);

const NotePriority = z.enum(["low", "normal", "high"]);

const NoteId = z
  .string()
  .trim()
  .regex(
    /^note_[0-9a-f]{12}$/,
    "Note ID must match format 'note_<12 lowercase hex chars>' (e.g. 'note_a1b2c3d4e5f6').",
  );

const NoteSummarySchema = z.object({
  id: NoteId,
  customer: z.string(),
  contact: z.string().nullable(),
  category: NoteCategory,
  priority: NotePriority,
  createdAt: z.string(),
});

const NoteSchema = NoteSummarySchema.extend({
  content: z.string(),
});

type NoteSummary = z.infer<typeof NoteSummarySchema>;
type NoteRecord = z.infer<typeof NoteSchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function makeRecoverableError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Creates a fresh McpServer per request. Notes live in Cloudflare Workers KV
 * (env.NOTES) rather than module-level memory so every Worker isolate sees the
 * same shared notes across concurrent and subsequent calls.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Account Notes MCP",
    version: "0.2.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List saved Stockroom customer account note summaries (ID, customer, contact, category, priority, createdAt) without full body text. Optionally filter by category or set a limit. Does NOT return full note text—call get_note with an ID to read the full note, or create_note to add one.",
      inputSchema: z.object({
        category: NoteCategory.optional().describe(
          "Optional category filter ('follow_up', 'pricing', 'order', 'issue', or 'general'). Omit to include all categories.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIST_LIMIT)
          .default(20)
          .describe(
            "Maximum number of notes to return (1 to 50). Defaults to 20.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        count: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit }) => {
      const notes: NoteSummary[] = [];
      let cursor: string | undefined;
      let hasMore = false;

      // Read KV key metadata in pages so listing stays one fast operation per page.
      do {
        const page = await env.NOTES.list<NoteSummary>({
          prefix: NOTE_PREFIX,
          limit: 100,
          cursor,
        });

        for (const entry of page.keys) {
          if (!entry.metadata) continue;
          if (category && entry.metadata.category !== category) continue;

          if (notes.length < limit) {
            notes.push(entry.metadata);
          } else {
            hasMore = true;
            break;
          }
        }

        if (hasMore || page.list_complete) {
          break;
        }
        cursor = page.cursor;
      } while (cursor);

      notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const summary =
        notes.length === 0
          ? category
            ? `No account notes found in category "${category}". Use create_note to add one.`
            : "No account notes found yet. Use create_note to add the first note."
          : `Found ${notes.length} account note(s)${category ? ` in "${category}"` : ""}${hasMore ? " (more available; increase limit or filter by category)" : ""}.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          notes,
          count: notes.length,
          truncated: hasMore,
        },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Retrieve the full text and metadata of one Stockroom account note by its ID (e.g. 'note_a1b2c3d4e5f6'). Use list_notes first if you do not have the note ID.",
      inputSchema: z.object({
        id: NoteId.describe(
          "Unique note identifier in the form 'note_<12 hex chars>' returned by list_notes or create_note.",
        ),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Get Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<NoteRecord>(noteKey(id), "json");
      if (!note) {
        return makeRecoverableError(
          `Note "${id}" was not found. Call list_notes to see available note IDs, or create_note to add a new note.`,
        );
      }

      const contactPart = note.contact ? ` (contact: ${note.contact})` : "";
      const summary = `[${note.id}] ${note.customer}${contactPart} [${note.category}/${note.priority}]: ${note.content}`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and persist a new Stockroom customer account note in shared KV storage. Returns the generated note ID and saved record. Use list_notes first if you want to check for existing notes on that customer.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1, "Customer name must not be empty.")
          .max(120, "Customer name must be 120 characters or fewer.")
          .describe("Customer or company name (e.g. 'Karachi Foods')."),
        contact: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Optional person spoken with at the customer (e.g. 'Ali')."),
        category: NoteCategory.default("general").describe(
          "Note category: 'follow_up', 'pricing', 'order', 'issue', or 'general'. Defaults to 'general'.",
        ),
        priority: NotePriority.default("normal").describe(
          "Urgency level: 'low', 'normal', or 'high'. Defaults to 'normal'.",
        ),
        content: z
          .string()
          .trim()
          .min(1, "Note content must not be empty.")
          .max(2000, "Note content must be 2000 characters or fewer.")
          .describe(
            "What happened or what needs to happen next (e.g. 'Called Ali, wants a price list on Friday').",
          ),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, contact, category, priority, content }) => {
      const id = `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const createdAt = new Date().toISOString();

      const note: NoteRecord = {
        id,
        customer,
        contact: contact ?? null,
        category,
        priority,
        content,
        createdAt,
      };

      const metadata: NoteSummary = {
        id,
        customer,
        contact: note.contact,
        category,
        priority,
        createdAt,
      };

      await env.NOTES.put(noteKey(id), JSON.stringify(note), { metadata });

      return {
        content: [
          {
            type: "text",
            text: `Saved account note ${id} for ${customer} (${category}, ${priority}).`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom account note by its ID. Cannot be undone. Checks that the note exists first; call list_notes if you do not have the ID.",
      inputSchema: z.object({
        id: NoteId.describe(
          "Unique note identifier in the form 'note_<12 hex chars>' to delete permanently.",
        ),
      }),
      outputSchema: z.object({
        deletedId: NoteId,
        deleted: z.boolean(),
      }),
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(noteKey(id));
      if (!existing) {
        return makeRecoverableError(
          `Cannot delete "${id}" because no note with that ID exists. Call list_notes to find valid note IDs.`,
        );
      }

      await env.NOTES.delete(noteKey(id));

      return {
        content: [{ type: "text", text: `Deleted account note ${id}.` }],
        structuredContent: { deletedId: id, deleted: true },
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  async fetch(
    request: Request,
    envArg: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return mcpHandler(request, envArg, ctx);
  },
} satisfies ExportedHandler<Env>;
