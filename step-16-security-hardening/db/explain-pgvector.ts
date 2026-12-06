import path from "node:path";
import { forTenant } from "../src/db.ts";
import { deterministicTestEmbed, toPgVectorLiteral } from "../src/embeddings.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow env vars directly.
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const appUrl =
    process.env.APP_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!appUrl) {
    throw new Error("APP_DATABASE_URL or DATABASE_URL is required.");
  }

  const orgId = process.env.COMPANY_A_ORG_ID?.trim() || "org_demo";
  const [queryVec] = deterministicTestEmbed([
    "What is our returns rule for opened items?",
  ]);
  const literal = toPgVectorLiteral(queryVec!);
  const disableSeqScan = process.argv.includes("--force-index");

  const plan = await forTenant(appUrl, orgId, async (db) => {
    if (disableSeqScan) {
      await db.query("SET LOCAL enable_seqscan = off");
    }
    const res = await db.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT pp.document_id, pp.line, pp.content,
              1 - (pp.embedding <=> $1::vector(1024)) AS similarity
       FROM public.policy_passages pp
       WHERE pp.org_id = $2
       ORDER BY pp.embedding <=> $1::vector(1024) ASC
       LIMIT 3`,
      [literal, orgId],
    );
    return res.rows.map((r) => r["QUERY PLAN"]);
  });

  console.log(
    `EXPLAIN output (orgId=${orgId}, forceIndex=${disableSeqScan}):\n${plan.join("\n")}`,
  );
}

main().catch((error) => {
  console.error("EXPLAIN failed:", error);
  process.exitCode = 1;
});
