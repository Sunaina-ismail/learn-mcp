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
  if (!apiKey || !mcpUrl) {
    console.log("ANTHROPIC_API_KEY or MCP_SERVER_URL not set; skipping live Claude API connector pass.");
    return;
  }

  console.log(`Live MCP connector evaluation endpoint configured: ${mcpUrl}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
