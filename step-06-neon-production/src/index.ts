import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import * as z from "zod";
import {
  type AuthenticatedTenantContext,
  createAuth,
  resolveMembershipForUser,
} from "./auth";
import { forTenant, resolveWorkerConnectionString } from "./db";
import { renderConsentPage, renderLoginPage } from "./pages";
import {
  BUSINESS_QUESTIONS,
  BusinessQuestionSchema,
  compareSchemaDesigns,
  createOrder,
  describeSalesSchema,
  getSalesSummary,
  IsoDateSchema,
  listOrders,
  OrderStatusSchema,
  runBusinessQuestion,
  SummaryGroupBySchema,
} from "./sales";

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

function getConnectionString(): string | null {
  return resolveWorkerConnectionString(
    env as unknown as {
      HYPERDRIVE?: { connectionString: string };
      APP_DATABASE_URL?: string;
      DATABASE_URL?: string;
    },
  );
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Sales Production MCP",
    version: "0.6.0",
  });

  server.registerTool(
    "list_orders",
    {
      title: "List Orders (Paginated & Filtered)",
      description:
        "Page through your company's orders newest-first with optional filters (status, customerId, productId, dateFrom, dateTo) and keyset cursor pagination. Use nextCursor on subsequent calls to fetch the next page.",
      inputSchema: z.object({
        status: OrderStatusSchema.optional().describe(
          "Optional order status filter ('pending', 'paid', 'shipped', 'delivered', 'cancelled').",
        ),
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe("Optional customer ID filter (e.g. 'cust_karachi_foods')."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe("Optional product ID filter (e.g. 'prod_oil_1l')."),
        dateFrom: IsoDateSchema.optional().describe(
          "Optional inclusive start date (YYYY-MM-DD).",
        ),
        dateTo: IsoDateSchema.optional().describe(
          "Optional inclusive end date (YYYY-MM-DD).",
        ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe("Opaque cursor returned as nextCursor by the previous list_orders call."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Page size between 1 and 25 (defaults to 10)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        count: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        orders: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "List Orders (Paginated & Filtered)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        listOrders(db, tenant.orgId, args),
      );

      if (!result.ok) {
        return makeRecoverableError(result.error);
      }

      const summary =
        result.count === 0
          ? `No matching orders found for "${tenant.orgName}".`
          : `Returned ${result.count} order(s) for "${tenant.orgName}" (hasMore=${result.hasMore}, nextCursor=${result.nextCursor ?? "null"}):\n${JSON.stringify(
              {
                hasMore: result.hasMore,
                nextCursor: result.nextCursor,
                orders: result.orders,
              },
              null,
              2,
            )}`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          orgId: result.orgId,
          count: result.count,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          orders: result.orders,
        },
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Get non-cancelled sales totals and a compact breakdown grouped by month, product, or customer within an optional date range.",
      inputSchema: z.object({
        groupBy: SummaryGroupBySchema.describe(
          "Dimension to aggregate by: 'month', 'product', or 'customer'.",
        ),
        dateFrom: IsoDateSchema.optional().describe(
          "Optional inclusive start date (YYYY-MM-DD).",
        ),
        dateTo: IsoDateSchema.optional().describe(
          "Optional inclusive end date (YYYY-MM-DD).",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe("Maximum breakdown rows (1 to 25)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        groupBy: SummaryGroupBySchema,
        totals: z.record(z.string(), z.unknown()),
        breakdown: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        getSalesSummary(db, tenant.orgId, args),
      );

      return {
        content: [
          {
            type: "text",
            text: `Sales summary (${result.groupBy}) for "${tenant.orgName}":\n${JSON.stringify(result, null, 2)}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new order and its line items in one atomic transaction scoped to your signed-in company. Validates customer and active products, snapshots products.current_price_cents into order_items.unit_price_cents, and fails cleanly if any validation fails.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("Customer ID in your company (e.g. 'cust_karachi_foods')."),
        orderDate: IsoDateSchema.optional().describe(
          "Order date in YYYY-MM-DD format (defaults to today UTC).",
        ),
        status: z
          .enum(["pending", "paid"])
          .default("pending")
          .describe("Initial order status ('pending' or 'paid')."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(80)
                .describe("Active product ID (e.g. 'prod_oil_1l')."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10000)
                .describe("Positive whole-number quantity."),
            }),
          )
          .min(1)
          .max(20)
          .describe("Non-empty list of unique line items (1 to 20 items)."),
      }),
      outputSchema: z.object({
        order: z.record(z.string(), z.unknown()),
      }),
      annotations: {
        title: "Create Sales Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        createOrder(db, tenant.orgId, args),
      );

      if (!result.ok) {
        return makeRecoverableError(result.error);
      }

      return {
        content: [
          {
            type: "text",
            text: `Created order ${result.order.orderId} for "${result.order.customerName}" (${result.order.itemCount} item(s), total $${result.order.totalUsd.toFixed(2)}):\n${JSON.stringify(result.order, null, 2)}`,
          },
        ],
        structuredContent: { order: result.order },
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Normalized Sales Schema",
      description:
        "Inspect the Postgres sales database structure (tables, columns, primary keys, foreign keys, CHECK/UNIQUE constraints, and Row-Level Security status) across staging and 3NF public schemas.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        columns: z.array(z.record(z.string(), z.unknown())),
        constraints: z.array(z.record(z.string(), z.unknown())),
        rlsStatus: z.array(z.record(z.string(), z.unknown())),
        designNotes: z.object({
          normalizationStages: z.array(z.string()),
          multiTenantKeyDesign: z.string(),
          deliberateCopyOnPurpose: z.string(),
        }),
      }),
      annotations: {
        title: "Describe Normalized Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        describeSalesSchema(db),
      );
      const tableCount = new Set(
        result.columns.map(
          (col) => `${String(col.table_schema)}.${String(col.table_name)}`,
        ),
      ).size;

      return {
        content: [
          {
            type: "text",
            text: `Described ${tableCount} tables (${result.columns.length} columns, ${result.constraints.length} constraints, RLS enforced on ${result.rlsStatus.length} tables):\n${JSON.stringify(result, null, 2)}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description: `Run one of 10 fixed, read-only, tenant-scoped SQL analytics queries against the 3NF sales database (${BUSINESS_QUESTIONS.join(", ")}). Always executed inside an RLS-scoped transaction for your signed-in company.`,
      inputSchema: z.object({
        question: BusinessQuestionSchema.describe(
          "Named business analytics question to run.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum rows to return for ranked or monthly queries (1 to 25)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        question: BusinessQuestionSchema,
        title: z.string(),
        description: z.string(),
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Answer Sales Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        runBusinessQuestion(db, tenant.orgId, question, limit),
      );

      const summary =
        result.rowCount === 0
          ? `No sales records exist yet for "${tenant.orgName}".`
          : `${result.title} for "${tenant.orgName}" returned ${result.rowCount} row(s):\n${JSON.stringify(result.rows, null, 2)}`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Table vs 3NF Design",
      description:
        "Compare staging.flat_sales against the normalized 3NF public tables for your company under RLS, highlighting multi-product 1NF violations, customer city contradictions, and historical price snapshots.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        tableCounts: z.array(z.record(z.string(), z.unknown())),
        anomaliesInFlatDesign: z.object({
          nonAtomicMultiProductRows: z.array(z.record(z.string(), z.unknown())),
          customerCityContradictions: z.array(z.record(z.string(), z.unknown())),
        }),
        historicalPricePreservationIn3nf: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Compare Flat Table vs 3NF Design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const tenant = requireTenantContext(ctx);
      const connStr = getConnectionString();
      if (!connStr) {
        return makeRecoverableError(
          "Database configuration missing: Hyperdrive or Postgres URL is not set on this Worker.",
        );
      }

      const result = await forTenant(connStr, tenant.orgId, (db) =>
        compareSchemaDesigns(db, tenant.orgId),
      );

      return {
        content: [
          {
            type: "text",
            text: `Design comparison for "${tenant.orgName}":\n${JSON.stringify(result, null, 2)}`,
          },
        ],
        structuredContent: result,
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
