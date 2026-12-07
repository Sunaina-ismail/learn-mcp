import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

interface EvalPromptCase {
  id: string;
  role: string;
  category: string;
  prompt: string;
  expectedTool: string;
  expectedWidget: string | null;
  readOnly: boolean;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface AnthropicContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
}

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with environment variables supplied directly.
  }
}

async function fetchToolsList(
  mcpUrl: string,
  bearerToken: string,
): Promise<McpToolDef[]> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    }),
  });

  if (!res.ok) {
    throw new Error(`tools/list failed with HTTP ${res.status}: ${await res.text()}`);
  }

  const json = (await res.json()) as {
    result?: { tools?: McpToolDef[] };
    error?: { message: string };
  };
  if (json.error) {
    throw new Error(`tools/list JSON-RPC error: ${json.error.message}`);
  }
  return json.result?.tools ?? [];
}

async function runChoiceOnlyEval(params: {
  apiKey: string;
  model: string;
  tools: McpToolDef[];
  cases: EvalPromptCase[];
}) {
  const anthropicTools = params.tools.map((t) => ({
    name: t.name,
    description: t.description ?? t.name,
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  const rows: Array<{
    id: string;
    expectedTool: string;
    chosenTool: string;
    passed: boolean;
    argsJson: string;
  }> = [];

  for (const item of params.cases) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: 512,
        system:
          "You are testing tool selection for the Stockroom MCP server. Pick the single best tool for the user's request.",
        tools: anthropicTools,
        messages: [{ role: "user", content: item.prompt }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic API choice eval error (${res.status}): ${await res.text()}`);
    }

    const body = (await res.json()) as { content?: AnthropicContentBlock[] };
    const toolBlock = body.content?.find((b) => b.type === "tool_use");
    const chosenTool = toolBlock?.name ?? "(none)";
    const passed = chosenTool === item.expectedTool;

    rows.push({
      id: item.id,
      expectedTool: item.expectedTool,
      chosenTool,
      passed,
      argsJson: JSON.stringify(toolBlock?.input ?? {}),
    });
  }

  return rows;
}

async function runReadOnlyMcpConnectorEval(params: {
  apiKey: string;
  model: string;
  mcpUrl: string;
  bearerToken: string;
  cases: EvalPromptCase[];
}) {
  const readCases = params.cases.filter((c) => c.readOnly).slice(0, 5);
  const rows: Array<{
    id: string;
    prompt: string;
    calledTool: string;
    passed: boolean;
  }> = [];

  for (const item of readCases) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: 800,
        mcp_servers: [
          {
            type: "url",
            url: params.mcpUrl,
            name: "stockroom-step-19",
            authorization_token: params.bearerToken,
          },
        ],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom-step-19" }],
        messages: [{ role: "user", content: item.prompt }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic MCP connector eval error (${res.status}): ${await res.text()}`);
    }

    const body = (await res.json()) as { content?: AnthropicContentBlock[] };
    const mcpUse = body.content?.find(
      (b) => b.type === "mcp_tool_use" || b.type === "tool_use",
    );
    const calledTool = mcpUse?.name ?? "(none)";
    rows.push({
      id: item.id,
      prompt: item.prompt,
      calledTool,
      passed: calledTool === item.expectedTool,
    });
  }

  return rows;
}

async function main(): Promise<void> {
  loadLocalEnv();

  const promptsPath = path.resolve(import.meta.dirname, "prompts-step19.json");
  const cases = JSON.parse(await readFile(promptsPath, "utf8")) as EvalPromptCase[];

  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const mcpUrl =
    process.env.MCP_EVAL_URL?.trim() ||
    "https://learn-mcp-step-19.sunaina-stockroom-mcp.workers.dev/mcp";
  const bearerToken = process.env.MCP_EVAL_TOKEN?.trim();
  const model = process.env.ANTHROPIC_EVAL_MODEL?.trim() || "claude-sonnet-4-5";

  if (!apiKey || !bearerToken) {
    console.log(
      [
        `Step 19 Generative UI Eval Runner ready (${cases.length} prompts loaded).`,
        `Missing ${!apiKey ? "ANTHROPIC_API_KEY" : ""}${!apiKey && !bearerToken ? " and " : ""}${!bearerToken ? "MCP_EVAL_TOKEN" : ""} in .dev.vars.`,
        "To run automated Claude API + MCP connector evals, set ANTHROPIC_API_KEY and MCP_EVAL_TOKEN in .dev.vars.",
        "Otherwise record the 20-prompt manual pass across claude.ai and ChatGPT in evals/results-step19.md.",
      ].join("\n"),
    );
    return;
  }

  const tools = await fetchToolsList(mcpUrl, bearerToken);
  console.log(`Loaded ${tools.length} tool definitions from ${mcpUrl}`);

  const choiceRows = await runChoiceOnlyEval({
    apiKey,
    model,
    tools,
    cases,
  });
  const choicePassed = choiceRows.filter((r) => r.passed).length;
  console.log(`Part 1 (Choice-only eval): ${choicePassed}/${choiceRows.length} passed.`);

  const connectorRows = await runReadOnlyMcpConnectorEval({
    apiKey,
    model,
    mcpUrl,
    bearerToken,
    cases,
  });
  const connectorPassed = connectorRows.filter((r) => r.passed).length;
  console.log(`Part 2 (Read-only MCP connector eval): ${connectorPassed}/${connectorRows.length} passed.`);

  const report = [
    "# Step 19 Automated Generative UI Eval Results",
    "",
    `- **Model:** \`${model}\``,
    `- **Server:** \`${mcpUrl}\``,
    `- **Part 1 (Choice-only, ${cases.length} prompts):** ${choicePassed}/${choiceRows.length}`,
    `- **Part 2 (Read-only live MCP connector, 5 prompts):** ${connectorPassed}/${connectorRows.length}`,
    "",
    "## Choice-Only Breakdown",
    "",
    "| ID | Expected Tool | Chosen Tool | Pass |",
    "| --- | --- | --- | --- |",
    ...choiceRows.map(
      (r) => `| ${r.id} | \`${r.expectedTool}\` | \`${r.chosenTool}\` | ${r.passed ? "PASS" : "FAIL"} |`,
    ),
    "",
    "## Live Read-Only Connector Breakdown",
    "",
    "| ID | Called Tool | Pass |",
    "| --- | --- | --- |",
    ...connectorRows.map(
      (r) => `| ${r.id} | \`${r.calledTool}\` | ${r.passed ? "PASS" : "FAIL"} |`,
    ),
  ].join("\n");

  await writeFile(path.resolve(import.meta.dirname, "results-step19.md"), report, "utf8");
  console.log("Wrote evals/results-step19.md");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
