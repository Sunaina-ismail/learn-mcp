import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { COMPANY_A_PRODUCTS, type CatalogProductSeed } from "../db/product-catalog.ts";
import {
  cosineSimilarity,
  embedTexts,
  POLICY_SIMILARITY_THRESHOLD,
  splitPolicyPassages,
} from "../src/embeddings.ts";

interface ExpectedCitation {
  type: "citation";
  documentId: string;
  line: number;
}

interface ExpectedAbstain {
  type: "abstain";
}

interface PolicyQuestionCase {
  id: string;
  company: "company-a" | "company-b";
  question: string;
  expected: ExpectedCitation | ExpectedAbstain;
}

interface ProductCodeCase {
  id: string;
  company: "company-a";
  query: string;
  expectedProductId: string;
}

interface RetrievalEvalSuite {
  minimumFoundInTop3: number;
  minimumAbstentions: number;
  policyQuestions: PolicyQuestionCase[];
  productCodeQuestions: ProductCodeCase[];
}

interface IndexedPassage {
  company: string;
  documentId: string;
  line: number;
  content: string;
  embedding: number[];
}

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running in CI without .dev.vars.
  }
}

async function loadCompanyPassages(
  company: "company-a" | "company-b",
  mode: string | undefined,
): Promise<IndexedPassage[]> {
  const dir = path.resolve(import.meta.dirname, "..", "db", "policies", company);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const rawPassages: Array<{ documentId: string; line: number; content: string }> = [];

  for (const file of files) {
    const content = await readFile(path.join(dir, file), "utf8");
    const parsed = splitPolicyPassages(content);
    for (const p of parsed) {
      rawPassages.push({ documentId: file, line: p.line, content: p.content });
    }
  }

  const vectors = await embedTexts(
    rawPassages.map((p) => p.content),
    { mode },
  );

  return rawPassages.map((p, i) => ({
    company,
    documentId: p.documentId,
    line: p.line,
    content: p.content,
    embedding: vectors[i]!,
  }));
}

function lexicalSkuBoost(product: CatalogProductSeed, query: string): number {
  const qUpper = query.trim().toUpperCase();
  const skuUpper = product.sku.toUpperCase();
  if (skuUpper === qUpper || qUpper.includes(skuUpper)) {
    return 0.55;
  }
  const haystack = `${product.sku} ${product.productName} ${product.description}`.toLowerCase();
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const hits = tokens.filter((tok) => haystack.includes(tok)).length;
  return hits > 0 ? Math.min(0.25, (hits / tokens.length) * 0.25) : 0;
}

async function main(): Promise<void> {
  loadLocalEnv();

  const useTestMode =
    process.argv.includes("--test") ||
    process.env.EMBED_MODE?.trim().toLowerCase() === "test";
  const mode = useTestMode ? "test" : undefined;

  const thresholdArg = process.argv.find((a) => a.startsWith("--threshold="));
  const threshold = thresholdArg
    ? Number(thresholdArg.slice("--threshold=".length))
    : POLICY_SIMILARITY_THRESHOLD;

  const evalPath = path.resolve(import.meta.dirname, "retrieval.json");
  const suite = JSON.parse(await readFile(evalPath, "utf8")) as RetrievalEvalSuite;

  const passagesByCompany = {
    "company-a": await loadCompanyPassages("company-a", mode),
    "company-b": await loadCompanyPassages("company-b", mode),
  };

  const questionVectors = await embedTexts(
    suite.policyQuestions.map((q) => q.question),
    { mode },
  );

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;

  console.log(
    `Running retrieval eval (embedder=${useTestMode ? "deterministic-test" : "@cf/baai/bge-m3"}, threshold=${threshold}):`,
  );

  for (let i = 0; i < suite.policyQuestions.length; i++) {
    const q = suite.policyQuestions[i]!;
    const qVec = questionVectors[i]!;
    const pool = passagesByCompany[q.company];

    const ranked = pool
      .map((p) => ({
        documentId: p.documentId,
        line: p.line,
        content: p.content,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity);

    const top3 = ranked.slice(0, 3);
    const aboveThreshold = top3.filter((r) => r.similarity >= threshold);
    const top1 = top3[0];

    if (q.expected.type === "abstain") {
      abstainTotal++;
      const passed = aboveThreshold.length === 0;
      if (passed) correctAbstentions++;
      console.log(
        `  [${passed ? "PASS" : "FAIL"}] ${q.id} (${q.company}) expected=abstain top1=${top1?.documentId}:${top1?.line} sim=${top1?.similarity}`,
      );
    } else {
      answerableTotal++;
      const expected = q.expected;
      const hitIndex = aboveThreshold.findIndex(
        (r) => r.documentId === expected.documentId && r.line === expected.line,
      );
      const passed = hitIndex !== -1;
      if (passed) foundInTop3++;
      console.log(
        `  [${passed ? "PASS" : "FAIL"}] ${q.id} (${q.company}) expected=${expected.documentId}:${expected.line} rank=${hitIndex === -1 ? "miss" : hitIndex + 1} top1=${top1?.documentId}:${top1?.line} sim=${top1?.similarity}`,
      );
    }
  }

  // Evaluate 3 product-code (SKU) questions: vector-only vs hybrid (vector + lexical/SKU).
  const productVecs = await embedTexts(
    COMPANY_A_PRODUCTS.map((p) => `${p.productName} (${p.sku}): ${p.description}`),
    { mode },
  );
  const codeQueryVecs = await embedTexts(
    suite.productCodeQuestions.map((q) => q.query),
    { mode },
  );

  let vectorOnlySkuHits = 0;
  let hybridSkuHits = 0;

  console.log("\nProduct-code (SKU) comparison (vector-only vs hybrid):");
  for (let i = 0; i < suite.productCodeQuestions.length; i++) {
    const item = suite.productCodeQuestions[i]!;
    const qVec = codeQueryVecs[i]!;

    const scored = COMPANY_A_PRODUCTS.map((p, idx) => {
      const vecSim = cosineSimilarity(qVec, productVecs[idx]!);
      const lex = lexicalSkuBoost(p, item.query);
      return {
        productId: p.productId,
        sku: p.sku,
        vecSim: Number(vecSim.toFixed(4)),
        hybridScore: Number(Math.min(1, vecSim + lex).toFixed(4)),
      };
    });

    const topVector = [...scored].sort((a, b) => b.vecSim - a.vecSim)[0]!;
    const topHybrid = [...scored].sort((a, b) => b.hybridScore - a.hybridScore)[0]!;

    if (topVector.productId === item.expectedProductId) vectorOnlySkuHits++;
    if (topHybrid.productId === item.expectedProductId) hybridSkuHits++;

    console.log(
      `  ${item.query}: vectorTop1=${topVector.productId} (${topVector.vecSim}), hybridTop1=${topHybrid.productId} (${topHybrid.hybridScore})`,
    );
  }

  console.log("\nSummary:");
  console.log(
    `  found-in-top-three: ${foundInTop3}/${answerableTotal} (min required: ${suite.minimumFoundInTop3})`,
  );
  console.log(
    `  correct abstentions: ${correctAbstentions}/${abstainTotal} (min required: ${suite.minimumAbstentions})`,
  );
  console.log(
    `  SKU top-1 (vector vs hybrid): ${vectorOnlySkuHits}/${suite.productCodeQuestions.length} -> ${hybridSkuHits}/${suite.productCodeQuestions.length}`,
  );

  if (
    foundInTop3 < suite.minimumFoundInTop3 ||
    correctAbstentions < suite.minimumAbstentions ||
    hybridSkuHits < suite.productCodeQuestions.length
  ) {
    process.exitCode = 1;
    console.error("FAIL: Retrieval quality dropped below required threshold.");
  }
}

main().catch((error) => {
  console.error("Retrieval evaluation failed:", error);
  process.exitCode = 1;
});
