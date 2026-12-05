import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import * as z from "zod";

/**
 * Creates a fresh McpServer instance for each incoming request so no
 * request-scoped state is ever shared across concurrent MCP calls.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Hello World MCP",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Return a friendly greeting for the given person's name. Does not store or look up user records; use get_time instead if you need the current time.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Name must not be empty")
          .max(100, "Name must be 100 characters or fewer")
          .describe("The name of the person to greet."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The generated greeting message."),
      }),
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's remote MCP server on Cloudflare Workers.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time in UTC or in an optional IANA timezone (such as 'Asia/Karachi' or 'America/New_York'). Use greet instead to greet a user.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional IANA timezone identifier (e.g. 'UTC', 'Asia/Karachi', 'America/New_York'). Defaults to 'UTC'.",
          ),
      }),
      outputSchema: z.object({
        iso: z.string().describe("Current UTC timestamp in ISO 8601 format."),
        formatted: z
          .string()
          .describe("Human-readable current date and time in the requested timezone."),
        timezone: z.string().describe("The IANA timezone used to format the time."),
      }),
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${tz}". Try a standard identifier like "UTC", "Asia/Karachi", or "America/New_York".`,
            },
          ],
        };
      }

      const iso = now.toISOString();
      const summary = `Current time in ${tz}: ${formatted} (${iso})`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          iso,
          formatted,
          timezone: tz,
        },
      };
    },
  );

  return server;
}

// Stateless MCP handler created once at module level; invokes createServer() per request.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
