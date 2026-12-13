import { readFile } from "node:fs/promises";
import path from "node:path";
import { deterministicTestEmbed, cosineSimilarity, splitPolicyPassages } from "../src/embeddings.ts";

interface RetrievalCase {
  id: string;
  orgId: string;
  query: string;
  expectAbstain: boolean;
  expectedCitation?: string;
}

async function runRetrievalEval(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const spec = JSON.parse(await readFile(path.join(import.meta.dirname, "retrieval.json"), "utf8")) as {
    expectedThreshold: number;
    cases: RetrievalCase[];
  };

  const folderByOrg: Record<string, string> = {
    org_alnoor_demo: "company-a",
    org_crescent_demo: "company-b",
  };

  const docsByOrg = new Map<string, Array<{ citation: string; content: string; vec: number[] }>>();
  for (const [orgId, folder] of Object.entries(folderByOrg)) {
    const dir = path.join(root, "db", "policies", folder);
    const items: Array<{ citation: string; content: string; vec: number[] }> = [];
    for (const file of ["returns-and-damage.md", "delivery-sla.md"]) {
      const raw = await readFile(path.join(dir, file), "utf8");
      const passages = splitPolicyPassages(raw);
      const vecs = deterministicTestEmbed(passages.map((p) => p.content));
      passages.forEach((p, idx) => {
        items.push({ citation: `${file}:${p.line}`, content: p.content, vec: vecs[idx]! });
      });
    }
    docsByOrg.set(orgId, items);
  }

  let passed = 0;
  for (const c of spec.cases) {
    const [qVec] = deterministicTestEmbed([c.query]);
    const scored = (docsByOrg.get(c.orgId) ?? [])
      .map((item) => ({ citation: item.citation, sim: cosineSimilarity(qVec!, item.vec) }))
      .sort((a, b) => b.sim - a.sim);

    const top = scored[0];
    const abstained = !top || top.sim < spec.expectedThreshold;
    const ok = c.expectAbstain
      ? abstained
      : !abstained && top?.citation === c.expectedCitation;

    if (ok) passed += 1;
    console.log(`[${ok ? "PASS" : "FAIL"}] ${c.id}: top=${top?.citation ?? "none"} (${top?.sim.toFixed(4) ?? 0}) abstain=${abstained}`);
    if (!ok) {
      throw new Error(`Retrieval eval failed on ${c.id}`);
    }
  }

  console.log(`\nRetrieval eval complete: ${passed}/${spec.cases.length} passed.`);
}

runRetrievalEval().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
