import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { forTenant, type SqlExecutor } from "../src/db.ts";
import {
  embedTexts,
  splitPolicyPassages,
  toPgVectorLiteral,
} from "../src/embeddings.ts";
import {
  COMPANY_A_PRODUCTS,
  COMPANY_B_PRODUCTS,
  type CatalogProductSeed,
} from "./product-catalog.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with environment variables supplied directly.
  }
}

function extractTitle(markdown: string, fallbackId: string): string {
  const firstHeading = markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /^#\s+/.test(line));
  return firstHeading ? firstHeading.replace(/^#\s+/, "").trim() : fallbackId;
}

async function seedPoliciesForOrg(
  db: SqlExecutor,
  orgId: string,
  policyFolder: string,
): Promise<number> {
  const dir = path.resolve(import.meta.dirname, "policies", policyFolder);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();

  let totalPassages = 0;

  for (const file of files) {
    const raw = await readFile(path.join(dir, file), "utf8");
    const documentId = file;
    const title = extractTitle(raw, documentId);
    const sourceHash = createHash("sha256").update(raw).digest("hex");
    const passages = splitPolicyPassages(raw);
    const vectors = await embedTexts(passages.map((p) => p.content));

    await db.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title, source_hash, passage_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (org_id, document_id) DO UPDATE SET
         title = EXCLUDED.title,
         source_hash = EXCLUDED.source_hash,
         passage_count = EXCLUDED.passage_count,
         updated_at = NOW()`,
      [orgId, documentId, title, sourceHash, passages.length],
    );

    await db.query(
      `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
      [orgId, documentId],
    );

    for (let i = 0; i < passages.length; i++) {
      const passage = passages[i]!;
      const vecLiteral = toPgVectorLiteral(vectors[i]!);
      await db.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector(1024))`,
        [orgId, documentId, passage.line, passage.content, vecLiteral],
      );
    }

    totalPassages += passages.length;
  }

  return totalPassages;
}

async function seedProductsForOrg(
  db: SqlExecutor,
  orgId: string,
  catalog: readonly CatalogProductSeed[],
): Promise<number> {
  const vectors = await embedTexts(
    catalog.map((p) => `${p.productName} (${p.sku}): ${p.description}`),
  );

  for (let i = 0; i < catalog.length; i++) {
    const item = catalog[i]!;
    const vecLiteral = toPgVectorLiteral(vectors[i]!);

    await db.query(
      `INSERT INTO public.categories (org_id, category_id, category_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, category_id) DO UPDATE SET category_name = EXCLUDED.category_name`,
      [orgId, item.categoryId, item.categoryName],
    );

    await db.query(
      `INSERT INTO public.products (
         org_id, product_id, category_id, sku, product_name,
         current_price_cents, is_active, description, description_embedding
       )
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8::vector(1024))
       ON CONFLICT (org_id, product_id) DO UPDATE SET
         product_name = EXCLUDED.product_name,
         description = EXCLUDED.description,
         description_embedding = EXCLUDED.description_embedding`,
      [
        orgId,
        item.productId,
        item.categoryId,
        item.sku,
        item.productName,
        item.currentPriceCents,
        item.description,
        vecLiteral,
      ],
    );
  }

  return catalog.length;
}

async function main(): Promise<void> {
  loadLocalEnv();

  const sharedUrl =
    process.env.APP_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!sharedUrl) {
    throw new Error("APP_DATABASE_URL or DATABASE_URL must be set to run embed.");
  }

  const enterpriseUrl =
    process.env.ENTERPRISE_APP_DATABASE_URL?.trim() ||
    process.env.ENTERPRISE_DATABASE_URL?.trim();

  const companyAOrgs = Array.from(
    new Set(
      [
        "org_demo",
        process.env.COMPANY_A_ORG_ID?.trim(),
        process.argv[2]?.trim(),
      ].filter((v): v is string => Boolean(v)),
    ),
  );

  const companyBOrgs = Array.from(
    new Set(
      [
        "org_beta",
        process.env.COMPANY_B_ORG_ID?.trim(),
        process.argv[3]?.trim(),
      ].filter((v): v is string => Boolean(v)),
    ),
  );

  for (const orgId of companyAOrgs) {
    const counts = await forTenant(sharedUrl, orgId, async (db) => {
      const passages = await seedPoliciesForOrg(db, orgId, "company-a");
      const products = await seedProductsForOrg(db, orgId, COMPANY_A_PRODUCTS);
      return { passages, products };
    });
    console.log(
      `[shared] Embedded company-a data for ${orgId}: ${counts.passages} passages, ${counts.products} products.`,
    );
  }

  for (const orgId of companyBOrgs) {
    const counts = await forTenant(sharedUrl, orgId, async (db) => {
      const passages = await seedPoliciesForOrg(db, orgId, "company-b");
      const products = await seedProductsForOrg(db, orgId, COMPANY_B_PRODUCTS);
      return { passages, products };
    });
    console.log(
      `[shared] Embedded company-b data for ${orgId}: ${counts.passages} passages, ${counts.products} products.`,
    );
  }

  if (enterpriseUrl) {
    const entCounts = await forTenant(enterpriseUrl, "org_enterprise_demo", async (db) => {
      const passages = await seedPoliciesForOrg(db, "org_enterprise_demo", "company-b");
      const products = await seedProductsForOrg(db, "org_enterprise_demo", COMPANY_B_PRODUCTS);
      return { passages, products };
    });
    console.log(
      `[enterprise] Embedded company-b data for org_enterprise_demo: ${entCounts.passages} passages, ${entCounts.products} products.`,
    );
  }
}

main().catch((error) => {
  console.error("Embedding script failed:", error);
  process.exitCode = 1;
});
