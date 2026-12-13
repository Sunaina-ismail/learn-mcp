import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { forTenant } from "../src/db.ts";
import {
  embedTexts,
  splitPolicyPassages,
  toPgVectorLiteral,
} from "../src/embeddings.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow direct env usage.
  }
}

export async function embedPoliciesForCompany(
  connectionString: string,
  orgId: string,
  folderName: "company-a" | "company-b",
): Promise<number> {
  const dir = path.resolve(import.meta.dirname, "policies", folderName);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();

  let totalPassages = 0;
  for (const file of files) {
    const raw = await readFile(path.join(dir, file), "utf8");
    const lines = raw.split(/\r?\n/);
    const titleLine = lines.find((l) => l.startsWith("# "));
    const title = titleLine ? titleLine.replace(/^#\s+/, "").trim() : file;
    const passages = splitPolicyPassages(raw);
    const sourceHash = createHash("sha256").update(raw).digest("hex");

    const mode = process.env.EMBED_MODE?.trim() || (process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID ? "cloudflare" : "test");
    const vectors = await embedTexts(
      passages.map((p) => p.content),
      {
        mode,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
        apiToken: process.env.WORKERS_AI_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN,
      },
    );

    await forTenant(connectionString, orgId, async (db) => {
      await db.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, doc_type, source_hash, passage_count, updated_at)
         VALUES ($1, $2, $3, 'supplier_policy', $4, $5, NOW())
         ON CONFLICT (org_id, document_id)
         DO UPDATE SET title = EXCLUDED.title, source_hash = EXCLUDED.source_hash, passage_count = EXCLUDED.passage_count, updated_at = NOW()`,
        [orgId, file, title, sourceHash, passages.length],
      );

      await db.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, file],
      );

      for (let i = 0; i < passages.length; i++) {
        const p = passages[i]!;
        await db.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector(1024))`,
          [orgId, file, p.line, p.content, toPgVectorLiteral(vectors[i]!)],
        );
      }
    });

    totalPassages += passages.length;
  }

  return totalPassages;
}

async function main(): Promise<void> {
  loadLocalEnv();
  const connectionString = process.env.APP_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("APP_DATABASE_URL or DATABASE_URL is missing.");
  }

  const aCount = await embedPoliciesForCompany(connectionString, "org_alnoor_demo", "company-a");
  const bCount = await embedPoliciesForCompany(connectionString, "org_crescent_demo", "company-b");
  const extraOrgId = process.argv[2]?.trim();
  if (extraOrgId) {
    await embedPoliciesForCompany(connectionString, extraOrgId, "company-a");
  }
  console.log(`Embedded supplier policy passages: org_alnoor_demo=${aCount}, org_crescent_demo=${bCount}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Embedding failed:", err);
    process.exitCode = 1;
  });
}
