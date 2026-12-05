import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import * as z from "zod";
import {
  type AuthenticatedTenantContext,
  createAuth,
  resolveMembershipForUser,
} from "./auth";
import { renderConsentPage, renderLoginPage } from "./pages";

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

function userNotePrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

function userNoteKey(orgId: string, userId: string, noteId: string): string {
  return `${userNotePrefix(orgId, userId)}${noteId}`;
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
 * Extracts the verified tenant and user identity attached by the `/mcp`
 * authentication gate. Never accepts orgId or userId from tool arguments.
 */
function requireTenantContext(ctx: {
  http?: { authInfo?: { extra?: Record<string, unknown> } };
}): AuthenticatedTenantContext {
  const extra = ctx.http?.authInfo?.extra as
    | Partial<AuthenticatedTenantContext>
    | undefined;

  if (!extra?.userId || !extra?.orgId || !extra?.role) {
    throw new Error("Missing verified authentication context on MCP request.");
  }

  return {
    userId: extra.userId,
    orgId: extra.orgId,
    orgName: extra.orgName ?? "Company",
    role: extra.role,
    email: extra.email ?? "",
  };
}

async function listUserNoteSummaries(
  tenant: AuthenticatedTenantContext,
  options?: {
    category?: z.infer<typeof NoteCategory>;
    limit?: number;
  },
): Promise<{ notes: NoteSummary[]; truncated: boolean }> {
  const prefix = userNotePrefix(tenant.orgId, tenant.userId);
  const limit = options?.limit ?? Number.POSITIVE_INFINITY;
  const category = options?.category;
  const notes: NoteSummary[] = [];
  let cursor: string | undefined;
  let hasMore = false;

  do {
    const page = await env.NOTES.list<NoteSummary>({
      prefix,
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
  return [
    `Note ID: ${note.id}`,
    `Customer: ${note.customer}`,
    ...(note.contact ? [`Contact: ${note.contact}`] : []),
    `Category: ${note.category}`,
    `Priority: ${note.priority}`,
    `Created: ${note.createdAt}`,
    "",
    note.content,
  ].join("\n");
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Account Notes MCP",
    version: "0.4.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List My Account Notes",
      description:
        "List your own saved Stockroom customer account note summaries (scoped to your signed-in account and company) without full body text. Optionally filter by category or limit. Call get_note to read full details, or create_note to add a new note.",
      inputSchema: z.object({
        category: NoteCategory.optional().describe(
          "Optional category filter ('follow_up', 'pricing', 'order', 'issue', or 'general').",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIST_LIMIT)
          .default(20)
          .describe("Maximum number of notes to return (1 to 50). Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        count: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "List My Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit }, ctx) => {
      const tenant = requireTenantContext(ctx);
      const { notes, truncated } = await listUserNoteSummaries(tenant, {
        category,
        limit,
      });

      const summary =
        notes.length === 0
          ? category
            ? `No notes found in "${category}" for ${tenant.orgName}. Use create_note to add one.`
            : `No notes found yet for ${tenant.email || "your account"} in ${tenant.orgName}. Use create_note to add the first note.`
          : `Found ${notes.length} note(s)${category ? ` in "${category}"` : ""} for ${tenant.orgName}${truncated ? " (more available; increase limit)" : ""}.`;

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
      title: "Get My Account Note",
      description:
        "Retrieve full details of one of your Stockroom account notes by its ID (e.g. 'note_a1b2c3d4e5f6'). Use list_notes first if you do not have the ID.",
      inputSchema: z.object({
        id: NoteId.describe(
          "Unique note identifier in the form 'note_<12 hex chars>' returned by list_notes or create_note.",
        ),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Get My Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      const tenant = requireTenantContext(ctx);
      const note = await env.NOTES.get<NoteRecord>(
        userNoteKey(tenant.orgId, tenant.userId, id),
        "json",
      );

      if (!note) {
        return makeRecoverableError(
          `Note "${id}" was not found for your account in ${tenant.orgName}. Call list_notes to see your note IDs, or create_note to add a new note.`,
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
        "Create and persist a new Stockroom customer account note scoped to your signed-in account and company.",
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
          .describe("Optional person spoken with at the customer."),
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
          .describe("Details of the customer interaction or follow-up."),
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
    async ({ customer, contact, category, priority, content }, ctx) => {
      const tenant = requireTenantContext(ctx);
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

      await env.NOTES.put(
        userNoteKey(tenant.orgId, tenant.userId, id),
        JSON.stringify(note),
        { metadata },
      );
      mcpHandler.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Saved account note ${id} for ${customer} in ${tenant.orgName} (${category}, ${priority}).`,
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
        "Permanently delete one of your own Stockroom account notes by its ID. Cannot be undone.",
      inputSchema: z.object({
        id: NoteId.describe("Unique note identifier to permanently delete."),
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
    async ({ id }, ctx) => {
      const tenant = requireTenantContext(ctx);
      const key = userNoteKey(tenant.orgId, tenant.userId, id);
      const existing = await env.NOTES.get(key);
      if (!existing) {
        return makeRecoverableError(
          `Cannot delete "${id}" because no note with that ID exists for your account. Call list_notes to find valid note IDs.`,
        );
      }

      await env.NOTES.delete(key);
      mcpHandler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted account note ${id}.` }],
        structuredContent: { deletedId: id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool: list the members and roles in your signed-in Stockroom company. Regular 'member' users are denied with a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
            joinedAt: z.string(),
          }),
        ),
      }),
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const tenant = requireTenantContext(ctx);
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return makeRecoverableError(
          `403 Forbidden: Only company admins or owners can list company members. Your current role in "${tenant.orgName}" is "${tenant.role}".`,
        );
      }

      const { results } = await env.DB.prepare(
        `SELECT m.userId AS userId, u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
         FROM member m
         JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY m.createdAt ASC`,
      )
        .bind(tenant.orgId)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
          joinedAt: string;
        }>();

      const members = results ?? [];
      const summary = `Company "${tenant.orgName}" has ${members.length} member(s): ${members
        .map((m) => `${m.name} <${m.email}> (${m.role})`)
        .join(", ")}.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          companyId: tenant.orgId,
          companyName: tenant.orgName,
          members,
        },
      };
    },
  );

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async (ctx) => {
        const tenant = requireTenantContext(ctx);
        const { notes } = await listUserNoteSummaries(tenant);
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
    }),
    {
      title: "Stockroom Account Note",
      description:
        "Read-only Stockroom customer account note scoped to the signed-in user and company.",
      mimeType: "text/plain",
    },
    async (uri, variables, ctx) => {
      const tenant = requireTenantContext(ctx);
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = NoteId.safeParse(rawId);
      if (!parsed.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid note URI "${uri.href}". Expected note://<note_12hexchars>.`,
        );
      }

      const note = await env.NOTES.get<NoteRecord>(
        userNoteKey(tenant.orgId, tenant.userId, parsed.data),
        "json",
      );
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
        "Create a structured weekly summary of your Stockroom customer account notes, optionally focused on one category or tag.",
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

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("Access-Control-Allow-Origin")) {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, mcp-session-id",
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonRpcError(status: number, message: string): Response {
  return withCorsHeaders(
    Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message },
        id: null,
      },
      { status },
    ),
  );
}

export default {
  async fetch(
    request: Request,
    envArg: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/login" && request.method === "GET") {
      return new Response(renderLoginPage(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      return new Response(renderConsentPage(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const secret = envArg.BETTER_AUTH_SECRET;
    if (!secret) {
      return new Response("Server configuration error: BETTER_AUTH_SECRET is not set.", {
        status: 500,
      });
    }

    const auth = createAuth(envArg.DB, secret, origin);

    if (url.pathname === "/mcp") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers":
              "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
          },
        });
      }

      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : undefined;
          const tokenOrgId =
            typeof claims.orgId === "string" ? claims.orgId : undefined;
          if (!userId) {
            return jsonRpcError(401, "Access token is missing subject claim.");
          }

          // Always re-check current company membership and role from D1 on every call.
          const membership = await resolveMembershipForUser(
            envArg.DB,
            userId,
            tokenOrgId,
          );
          if (!membership || (tokenOrgId && membership.orgId !== tokenOrgId)) {
            return jsonRpcError(
              403,
              "Forbidden: user is no longer a member of the authorized company.",
            );
          }

          const bearer = req.headers.get("authorization")?.slice("Bearer ".length).trim() ?? "";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(/\s+/).filter(Boolean)
              : [];

          return mcpHandler.fetch(req, {
            authInfo: {
              token: bearer,
              clientId: typeof claims.azp === "string" ? claims.azp : "mcp-client",
              scopes,
              extra: {
                userId,
                orgId: membership.orgId,
                orgName: membership.orgName,
                role: membership.role,
                email: membership.email,
              },
            },
          });
        },
        {
          resource: `${origin}/mcp`,
        },
      );

      return withCorsHeaders(await protectedMcp(request));
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const rewritten = new URL(request.url);
      rewritten.pathname = "/.well-known/oauth-authorization-server/api/auth";
      return auth.handler(new Request(rewritten.toString(), request));
    }

    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
