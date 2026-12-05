import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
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

describe("learn-mcp-step-02 Stockroom notes MCP server", () => {
  it("lists the four notes tools with expected safety annotations", async () => {
    const { status, data } = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    expect(status).toBe(200);
    const tools = data.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()]).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
    ]);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists, filters, reads, and deletes notes in Workers KV", async () => {
    const created = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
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
    expect(created.data.result?.isError).not.toBe(true);
    const createdNote = created.data.result?.structuredContent?.note as {
      id: string;
      customer: string;
      category: string;
      priority: string;
    };
    expect(createdNote.id).toMatch(/^note_[0-9a-f]{12}$/);
    expect(createdNote.customer).toBe("Karachi Foods");

    const listed = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: { category: "pricing" },
      },
    });

    expect(listed.status).toBe(200);
    const notes = listed.data.result?.structuredContent?.notes as Array<{ id: string }>;
    expect(notes.some((note) => note.id === createdNote.id)).toBe(true);

    const emptyCategory = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: { category: "issue" },
      },
    });

    expect(emptyCategory.status).toBe(200);
    expect(emptyCategory.data.result?.structuredContent?.count).toBe(0);

    const fetched = await mcpPost({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(fetched.status).toBe(200);
    const fetchedNote = fetched.data.result?.structuredContent?.note as { content: string };
    expect(fetchedNote.content).toContain("price list on Friday");

    const deleted = await mcpPost({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(deleted.status).toBe(200);
    expect(deleted.data.result?.structuredContent).toEqual({
      deletedId: createdNote.id,
      deleted: true,
    });

    const missingAfterDelete = await mcpPost({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(missingAfterDelete.status).toBe(200);
    expect(missingAfterDelete.data.result?.isError).toBe(true);
    expect(missingAfterDelete.data.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("returns recoverable errors for missing notes and handles concurrent creates", async () => {
    const missingDelete = await mcpPost({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: "note_000000000000" },
      },
    });

    expect(missingDelete.status).toBe(200);
    expect(missingDelete.data.result?.isError).toBe(true);
    expect(missingDelete.data.result?.content?.[0]?.text).toContain("list_notes");

    const invalidInput = await mcpPost({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: "bad-id" },
      },
    });

    expect(invalidInput.status).toBe(200);
    expect(invalidInput.data.result?.isError).toBe(true);

    const concurrent = await Promise.all(
      ["Lahore Traders", "Multan Wholesale", "Quetta Mart"].map((customer, index) =>
        mcpPost({
          jsonrpc: "2.0",
          id: 100 + index,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: {
              customer,
              content: `Follow up with ${customer}`,
            },
          },
        }),
      ),
    );

    const ids = concurrent.map(
      (res) => (res.data.result?.structuredContent?.note as { id: string }).id,
    );
    expect(new Set(ids).size).toBe(3);
  });
});
