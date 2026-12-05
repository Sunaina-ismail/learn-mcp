import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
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

function noteUri(id: string): string {
  return `note://${id}`;
}

function makeRecoverableError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Lists note summaries from KV key metadata so both list_notes and
 * resources/list share one fast, non-N+1 read path.
 */
async function listNoteSummaries(options?: {
  category?: z.infer<typeof NoteCategory>;
  limit?: number;
}): Promise<{ notes: NoteSummary[]; truncated: boolean }> {
  const limit = options?.limit ?? Number.POSITIVE_INFINITY;
  const category = options?.category;
  const notes: NoteSummary[] = [];
  let cursor: string | undefined;
  let hasMore = false;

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
  return { notes, truncated: hasMore };
}

function formatNoteResourceText(note: NoteRecord): string {
  const lines = [
    `Note ID: ${note.id}`,
    `Customer: ${note.customer}`,
    ...(note.contact ? [`Contact: ${note.contact}`] : []),
    `Category: ${note.category}`,
    `Priority: ${note.priority}`,
    `Created: ${note.createdAt}`,
    "",
    note.content,
  ];
  return lines.join("\n");
}

/**
 * Creates a fresh McpServer per request exposing tools (model-controlled),
 * note://{id} resources (application/user-controlled), and the summarize_notes
 * prompt (user-controlled).
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Account Notes MCP",
    version: "0.3.0",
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
      const { notes, truncated } = await listNoteSummaries({ category, limit });

      const summary =
        notes.length === 0
          ? category
            ? `No account notes found in category "${category}". Use create_note to add one.`
            : "No account notes found yet. Use create_note to add the first note."
          : `Found ${notes.length} account note(s)${category ? ` in "${category}"` : ""}${truncated ? " (more available; increase limit or filter by category)" : ""}.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          notes,
          count: notes.length,
          truncated,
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
      mcpHandler.notify.resourcesChanged();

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
      mcpHandler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted account note ${id}.` }],
        structuredContent: { deletedId: id, deleted: true },
      };
    },
  );

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const { notes } = await listNoteSummaries();
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: `${note.customer} (${note.category})`,
            title: `${note.customer} — ${note.category} (${note.priority})`,
            description: note.contact
              ? `Account note for ${note.customer} (contact: ${note.contact}, priority: ${note.priority})`
              : `Account note for ${note.customer} (priority: ${note.priority})`,
            mimeType: "text/plain",
          })),
        };
      },
      complete: {
        id: async (value) => {
          const { notes } = await listNoteSummaries();
          return notes
            .map((note) => note.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Stockroom Account Note",
      description:
        "Read-only Stockroom customer account note so users or the host app can attach specific account context to a conversation.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = NoteId.safeParse(rawId);
      if (!parsed.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid note URI "${uri.href}". Expected note://<note_12hexchars>.`,
        );
      }

      const note = await env.NOTES.get<NoteRecord>(noteKey(parsed.data), "json");
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Account note "${parsed.data}" was not found.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteResourceText(note),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize My Notes",
      description:
        "Create a structured weekly summary of Stockroom customer account notes, optionally focused on one category or tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(60)
          .optional()
          .describe(
            "Optional category or tag to focus on (e.g. 'pricing', 'follow_up', 'order', 'issue', or 'general').",
          ),
      }),
    },
    ({ tag }) => {
      const scopeInstruction = tag
        ? `Focus specifically on notes matching the tag or category "${tag}".`
        : "Include all available account notes across categories.";

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Prepare a clear weekly Stockroom account notes summary for a sales manager.",
                scopeInstruction,
                "First check any `note://` resources already attached to this conversation, then call `list_notes` (and `get_note` for full details of relevant notes) so nothing important is missed.",
                "Group action items by customer, highlight high-priority follow-ups first, and list any open deadlines or requested quotes.",
              ].join("\n\n"),
            },
          },
        ],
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
