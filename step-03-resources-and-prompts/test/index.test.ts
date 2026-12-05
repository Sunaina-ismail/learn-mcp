import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{ name: string; title?: string }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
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
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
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

describe("learn-mcp-step-03 tools, resources, and prompts", () => {
  it("lists note resources, templates, and prompts alongside tools", async () => {
    const created = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          customer: "Karachi Foods",
          contact: "Ali",
          category: "pricing",
          priority: "high",
          content: "Called Ali at Karachi Foods, wants a price list on Friday.",
        },
      },
    });

    expect(created.status).toBe(200);
    const noteId = (created.data.result?.structuredContent?.note as { id: string }).id;

    const listedResources = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/list",
    });

    expect(listedResources.status).toBe(200);
    const uris = listedResources.data.result?.resources?.map((r) => r.uri) ?? [];
    expect(uris).toContain(`note://${noteId}`);

    const listedTemplates = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/templates/list",
    });

    expect(listedTemplates.status).toBe(200);
    const templates =
      listedTemplates.data.result?.resourceTemplates?.map((t) => t.uriTemplate) ?? [];
    expect(templates).toContain("note://{id}");

    const readResource = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: `note://${noteId}` },
    });

    expect(readResource.status).toBe(200);
    const resourceText = readResource.data.result?.contents?.[0]?.text ?? "";
    expect(resourceText).toContain("Karachi Foods");
    expect(resourceText).toContain("price list on Friday");

    const listedPrompts = await mcpPost({
      jsonrpc: "2.0",
      id: 5,
      method: "prompts/list",
    });

    expect(listedPrompts.status).toBe(200);
    const promptNames = listedPrompts.data.result?.prompts?.map((p) => p.name) ?? [];
    expect(promptNames).toContain("summarize_notes");

    const gotPrompt = await mcpPost({
      jsonrpc: "2.0",
      id: 6,
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: { tag: "pricing" },
      },
    });

    expect(gotPrompt.status).toBe(200);
    const promptText = gotPrompt.data.result?.messages?.[0]?.content.text ?? "";
    expect(promptText).toContain("pricing");
    expect(promptText).toContain("list_notes");
    expect(promptText).toContain("note://");
  });

  it("returns a JSON-RPC error when reading a missing note resource and updates resources/list after delete", async () => {
    const created = await mcpPost({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          customer: "Lahore Traders",
          content: "Confirm Tuesday delivery slot.",
        },
      },
    });
    const noteId = (created.data.result?.structuredContent?.note as { id: string }).id;

    const deleted = await mcpPost({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });
    expect(deleted.status).toBe(200);

    const listedAfterDelete = await mcpPost({
      jsonrpc: "2.0",
      id: 12,
      method: "resources/list",
    });
    const uris = listedAfterDelete.data.result?.resources?.map((r) => r.uri) ?? [];
    expect(uris).not.toContain(`note://${noteId}`);

    const readMissing = await mcpPost({
      jsonrpc: "2.0",
      id: 13,
      method: "resources/read",
      params: { uri: `note://${noteId}` },
    });
    expect(readMissing.data.error).toBeDefined();
  });
});
