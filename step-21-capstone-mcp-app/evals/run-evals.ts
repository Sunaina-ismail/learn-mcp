import { readFile } from "node:fs/promises";
import path from "node:path";

interface EvalPrompt {
  id: string;
  role: string;
  prompt: string;
  expectedTool: string;
  expectedWidget: string | null;
}

async function main(): Promise<void> {
  const prompts = JSON.parse(
    await readFile(path.join(import.meta.dirname, "prompts.json"), "utf8"),
  ) as EvalPrompt[];

  const indexSrc = await readFile(
    path.resolve(import.meta.dirname, "..", "src", "index.ts"),
    "utf8",
  );

  let registered = 0;
  for (const p of prompts) {
    const exists =
      indexSrc.includes(`"${p.expectedTool}"`) || indexSrc.includes(`'${p.expectedTool}'`);
    if (!exists) {
      throw new Error(`Eval prompt ${p.id} references missing server tool: ${p.expectedTool}`);
    }
    registered += 1;
  }

  console.log(`Offline schema/tool alignment check passed for ${registered}/${prompts.length} prompts.`);

  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const mcpUrl = process.env.MCP_SERVER_URL?.trim();
  const mcpToken = process.env.MCP_BEARER_TOKEN?.trim();
  if (!apiKey || !mcpUrl) {
    console.log("ANTHROPIC_API_KEY or MCP_SERVER_URL not set; skipping live Claude API connector pass.");
    return;
  }

  let livePassed = 0;
  for (const p of prompts) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
      },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_EVAL_MODEL?.trim() || "claude-sonnet-4-20250514",
        max_tokens: 512,
        messages: [{ role: "user", content: p.prompt }],
        mcp_servers: [
          {
            type: "url",
            url: mcpUrl,
            name: "stockroom-inventory",
            ...(mcpToken ? { authorization_token: mcpToken } : {}),
          },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error(`Claude API MCP eval failed on ${p.id} (${response.status}): ${await response.text()}`);
    }

    const body = (await response.json()) as {
      content?: Array<{ type: string; name?: string }>;
    };
    const calledTools = (body.content ?? [])
      .filter((block) => block.type === "mcp_tool_use" && typeof block.name === "string")
      .map((block) => block.name!);
    const matched = calledTools.includes(p.expectedTool);
    if (matched) livePassed += 1;
    console.log(`[${matched ? "PASS" : "FAIL"}] ${p.id}: expected=${p.expectedTool}, called=${calledTools.join(",") || "none"}`);
  }

  console.log(`\nLive Claude API MCP connector evaluation: ${livePassed}/${prompts.length} passed.`);
  if (livePassed < prompts.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
