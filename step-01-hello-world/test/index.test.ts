import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{ name: string; description?: string }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function mcpPost(body: unknown): Promise<{ status: number; data: JsonRpcResponse }> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw
      .split("\n")
      .find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`Expected SSE data event, got: ${raw}`);
    }
    return {
      status: response.status,
      data: JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse,
    };
  }

  return {
    status: response.status,
    data: (await response.json()) as JsonRpcResponse,
  };
}

describe("learn-mcp-step-01 stateless MCP server", () => {
  it("lists greet and get_time tools at /mcp", async () => {
    const { status, data } = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    expect(status).toBe(200);
    const toolNames = data.result?.tools?.map((tool) => tool.name) ?? [];
    expect(toolNames).toContain("greet");
    expect(toolNames).toContain("get_time");
  });

  it("handles 20 concurrent greet calls without mixing state across requests", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `StockroomUser-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        mcpPost({
          jsonrpc: "2.0",
          id: index + 100,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        }),
      ),
    );

    responses.forEach(({ status, data }, index) => {
      const expectedName = names[index];
      expect(status).toBe(200);
      expect(data.error).toBeUndefined();
      expect(data.result?.isError).not.toBe(true);

      const text = data.result?.content?.[0]?.text ?? "";
      expect(text).toContain(expectedName);
      expect(data.result?.structuredContent).toEqual({
        greeting: `Hello, ${expectedName}! Welcome to Stockroom's remote MCP server on Cloudflare Workers.`,
      });
    });
  });

  it("returns current time in get_time and reports an error for invalid timezones", async () => {
    const valid = await mcpPost({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Asia/Karachi" },
      },
    });

    expect(valid.status).toBe(200);
    expect(valid.data.result?.isError).not.toBe(true);
    expect(valid.data.result?.structuredContent?.timezone).toBe("Asia/Karachi");

    const invalid = await mcpPost({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Mars/Olympus_Mons" },
      },
    });

    expect(invalid.status).toBe(200);
    expect(invalid.data.result?.isError).toBe(true);
    expect(invalid.data.result?.content?.[0]?.text).toContain("Invalid IANA timezone");
  });
});
