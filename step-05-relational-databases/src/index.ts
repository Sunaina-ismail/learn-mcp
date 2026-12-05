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
import { renderConsentPage, renderLoginPage } from "./pages";
import {
  BUSINESS_QUESTIONS,
  BusinessQuestionSchema,
  compareSchemaDesigns,
  describeSalesSchema,
  runBusinessQuestion,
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

function getDatabaseUrl(): string | null {
  const value = env.DATABASE_URL?.trim();
  return value ? value : null;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Sales Intelligence MCP",
    version: "0.5.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Normalized Sales Schema",
      description:
        "Inspect the Postgres sales database structure (tables, columns, primary keys, foreign keys, CHECK/UNIQUE constraints) across the unnormalized staging tables and 3NF public tables, plus notes on multi-tenant composite org_id keys and why order_items.unit_price_cents is kept on purpose.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        columns: z.array(z.record(z.string(), z.unknown())),
        constraints: z.array(z.record(z.string(), z.unknown())),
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
      requireTenantContext(ctx);
      const databaseUrl = getDatabaseUrl();
      if (!databaseUrl) {
        return makeRecoverableError(
          "Database configuration missing: DATABASE_URL is not set on this Worker.",
        );
      }

      const result = await describeSalesSchema(databaseUrl);
      const tableCount = new Set(
        result.columns.map(
          (col) => `${String(col.table_schema)}.${String(col.table_name)}`,
        ),
      ).size;

      return {
        content: [
          {
            type: "text",
            text: `Described ${tableCount} tables (${result.columns.length} columns, ${result.constraints.length} constraints) across staging and 3NF public schemas:\n${JSON.stringify(result, null, 2)}`,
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
      description: `Run one of 10 fixed, read-only, tenant-scoped SQL analytics queries against the 3NF sales database (${BUSINESS_QUESTIONS.join(", ")}). Always scoped to your signed-in company.`,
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
      const databaseUrl = getDatabaseUrl();
      if (!databaseUrl) {
        return makeRecoverableError(
          "Database configuration missing: DATABASE_URL is not set on this Worker.",
        );
      }

      const result = await runBusinessQuestion(
        databaseUrl,
        tenant.orgId,
        question,
        limit,
      );

      const summary =
        result.rowCount === 0
          ? `No sales records exist yet for company "${tenant.orgName}" (${tenant.orgId}). Run "npm run db:seed -- ${tenant.orgId}" to load sample sales data.`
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
        "Compare staging.flat_sales against the normalized 3NF public tables for your company, highlighting real anomalies such as multi-product comma-separated cells, customer city contradictions (e.g. Karachi vs Lahore for the same customer), and historical vs current product prices.",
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
      const databaseUrl = getDatabaseUrl();
      if (!databaseUrl) {
        return makeRecoverableError(
          "Database configuration missing: DATABASE_URL is not set on this Worker.",
        );
      }

      const result = await compareSchemaDesigns(databaseUrl, tenant.orgId);

      const summary = [
        `Design comparison for "${tenant.orgName}" (${tenant.orgId}):`,
        `- 1NF multi-product rows found in staging.flat_sales: ${result.anomaliesInFlatDesign.nonAtomicMultiProductRows.length}`,
        `- Customer city contradictions in staging.flat_sales: ${result.anomaliesInFlatDesign.customerCityContradictions.length}`,
        `- Products with historical price drift preserved in order_items.unit_price_cents: ${result.historicalPricePreservationIn3nf.length}`,
        "",
        JSON.stringify(result, null, 2),
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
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
