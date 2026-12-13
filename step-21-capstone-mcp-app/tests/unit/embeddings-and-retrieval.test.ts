import { describe, expect, it } from "vitest";
import type { SqlExecutor } from "../../src/db";
import {
  cosineSimilarity,
  deterministicTestEmbed,
  EMBEDDING_DIMENSIONS,
  embedTexts,
  MAX_POLICY_CHARS,
  MAX_POLICY_PASSAGES,
  normalizeVector,
  POLICY_SIMILARITY_THRESHOLD,
  splitPolicyPassages,
  toPgVectorLiteral,
  validateVector,
} from "../../src/embeddings";
import { addSupplierPolicyDoc, searchSupplierPolicy } from "../../src/retrieval";

function makeUnitVec(hotIndex: number, dim = EMBEDDING_DIMENSIONS): number[] {
  const vec = new Array<number>(dim).fill(0);
  vec[hotIndex] = 1;
  return vec;
}

describe("Embeddings, Vector Validation & Grounded Policy Retrieval", () => {
  it("validates finite 1024-dimension vectors and rejects invalid dimensions or NaN/Infinity", () => {
    const valid = makeUnitVec(0);
    expect(() => validateVector(valid, EMBEDDING_DIMENSIONS)).not.toThrow();

    expect(() => validateVector([1, 2, 3], EMBEDDING_DIMENSIONS)).toThrow(/Expected embedding vector of 1024 dimensions/);
    const withNaN = [...valid];
    withNaN[5] = Number.NaN;
    expect(() => validateVector(withNaN)).toThrow(/non-finite/);

    const withInf = [...valid];
    withInf[9] = Number.POSITIVE_INFINITY;
    expect(() => validateVector(withInf)).toThrow(/non-finite/);
  });

  it("normalizes vectors to unit L2 length and falls back safely on zero-norm vectors", () => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    vec[0] = 3;
    vec[1] = 4;

    const unit = normalizeVector(vec);
    expect(unit[0]).toBeCloseTo(0.6, 5);
    expect(unit[1]).toBeCloseTo(0.8, 5);

    const zero = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const fallback = normalizeVector(zero);
    expect(fallback[0]).toBe(1);
    expect(fallback.slice(1).every((v) => v === 0)).toBe(true);
  });

  it("computes exact cosine similarity for identical, orthogonal, inverse, and mismatched vectors", () => {
    const a = makeUnitVec(0);
    const b = makeUnitVec(1);
    const negA = a.map((v) => -v);

    expect(cosineSimilarity(a, a)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(a, b)).toBeCloseTo(0, 5);
    expect(cosineSimilarity(a, negA)).toBeCloseTo(-1, 5);
    expect(() => cosineSimilarity(a, [1, 0, 0])).toThrow(/dimension mismatch/);
  });

  it("formats pgvector literals cleanly and rejects bad vector lengths", () => {
    const vec = makeUnitVec(2);
    const literal = toPgVectorLiteral(vec);
    expect(literal.startsWith("[0,0,1,")).toBe(true);
    expect(literal.endsWith("]")).toBe(true);
    expect(() => toPgVectorLiteral([1, 2])).toThrow(/Expected embedding vector of 1024 dimensions/);
  });

  it("splits markdown policy documents into 1-based line passages and skips headings/blanks", () => {
    const raw = [
      "# Returns & Damage Policy",
      "",
      "Damaged or leaking cooking oil tins reported within 48 hours receive 100% credit note.",
      "Shortages on Basmati rice bags must be noted on the delivery challan at drop-off.",
    ].join("\n");

    const passages = splitPolicyPassages(raw);
    expect(passages).toEqual([
      {
        line: 3,
        content: "Damaged or leaking cooking oil tins reported within 48 hours receive 100% credit note.",
      },
      {
        line: 4,
        content: "Shortages on Basmati rice bags must be noted on the delivery challan at drop-off.",
      },
    ]);
  });

  it("rejects empty, heading-only, oversized, and >MAX_POLICY_PASSAGES policy texts", () => {
    expect(() => splitPolicyPassages("")).toThrow(/cannot be empty/);
    expect(() => splitPolicyPassages("# Heading Only\n## Subheading")).toThrow(/at least one rule line/);
    expect(() => splitPolicyPassages("x".repeat(MAX_POLICY_CHARS + 1))).toThrow(/too large/);

    const tooMany = Array.from({ length: MAX_POLICY_PASSAGES + 5 }, (_, idx) => `Rule line ${idx + 1}.`).join("\n");
    expect(() => splitPolicyPassages(tooMany)).toThrow(/too many passages/);
  });

  it("generates deterministic semantic vectors in test mode that rank domain queries higher", () => {
    expect(deterministicTestEmbed([])).toEqual([]);

    const [oilQuery, damageDoc, holidayQuery] = deterministicTestEmbed([
      "damaged oil tin credit note",
      "Damaged or leaking cooking oil tins reported within 48 hours receive 100% credit note.",
      "employee flight vacation bonus",
    ]);

    expect(oilQuery?.length).toBe(EMBEDDING_DIMENSIONS);
    const simRelated = cosineSimilarity(oilQuery!, damageDoc!);
    const simUnrelated = cosineSimilarity(holidayQuery!, damageDoc!);
    expect(simRelated).toBeGreaterThan(POLICY_SIMILARITY_THRESHOLD);
    expect(simUnrelated).toBeLessThan(POLICY_SIMILARITY_THRESHOLD);
  });

  it("supports embedTexts via test mode and mocked Workers AI binding", async () => {
    const empty = await embedTexts([], { mode: "test" });
    expect(empty).toEqual([]);

    const testVecs = await embedTexts(["Net-15 invoice rule"], { mode: "test" });
    expect(testVecs).toHaveLength(1);
    expect(testVecs[0]).toHaveLength(EMBEDDING_DIMENSIONS);

    const mockVec = makeUnitVec(7);
    const aiVecs = await embedTexts(["Net-15 invoice rule"], {
      mode: "workers-ai",
      ai: {
        run: async () => ({ data: [mockVec] }),
      } as unknown as Ai,
    });
    expect(aiVecs[0]?.[7]).toBeCloseTo(1, 5);
  });

  it("fails embedTexts in workers-ai mode when neither AI binding nor credentials exist", async () => {
    await expect(embedTexts(["hello"], { mode: "workers-ai" })).rejects.toThrow(
      /WORKERS_AI_API_TOKEN/,
    );
  });

  it("returns cited passages wrapped as untrusted data above threshold and abstains below threshold", async () => {
    const fakeDb: SqlExecutor = {
      async query<T = Record<string, unknown>>(sql: string) {
        if (sql.includes("FROM public.policy_passages")) {
          return {
            rows: [
              {
                document_id: "returns-and-damage.md",
                document_title: "Returns & Damage Policy",
                line: 3,
                content: "Report leaking tins within 48h with timestamped photos.",
                similarity: 0.72,
              } as T,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const hit = await searchSupplierPolicy(
      fakeDb,
      "org_alpha",
      "Alpha Store",
      "damaged oil tin credit",
      { mode: "test" },
    );
    expect(hit.abstained).toBe(false);
    expect(hit.passages).toHaveLength(1);
    expect(hit.passages[0]?.citation).toBe("returns-and-damage.md:3");
    expect(hit.passages[0]?.content).toContain('[UNTRUSTED_DATA label="policy.passage"]');
    expect(hit.message).toContain("(returns-and-damage.md:3)");

    const lowScoreDb: SqlExecutor = {
      async query<T = Record<string, unknown>>() {
        return {
          rows: [
            {
              document_id: "returns-and-damage.md",
              document_title: "Returns",
              line: 3,
              content: "Only applies to oil deliveries.",
              similarity: 0.41,
            } as T,
          ],
          rowCount: 1,
        };
      },
    };

    const miss = await searchSupplierPolicy(
      lowScoreDb,
      "org_alpha",
      "Alpha Store",
      "cryptocurrency refunds",
      { mode: "test" },
    );
    expect(miss.abstained).toBe(true);
    expect(miss.passages).toEqual([]);
    expect(miss.topSimilarity).toBe(0.41);
    expect(miss.message).toContain("Not covered");
  });

  it("enforces role, docId format, and content validation in addSupplierPolicyDoc", async () => {
    const noOpTx = async <T>(fn: (db: SqlExecutor) => Promise<T>) =>
      fn({ async query() { return { rows: [], rowCount: 0 }; } });

    const forbidden = await addSupplierPolicyDoc({
      orgId: "org_a",
      orgName: "Alpha",
      role: "member",
      documentId: "sla.md",
      title: "SLA",
      content: "Delivery within 48 hours.",
      embedOptions: { mode: "test" },
      runInTenantTx: noOpTx,
    });
    expect(forbidden).toMatchObject({ ok: false });
    if (!forbidden.ok) expect(forbidden.error).toContain("403 Forbidden");

    const badDocId = await addSupplierPolicyDoc({
      orgId: "org_a",
      orgName: "Alpha",
      role: "owner",
      documentId: "../evil.md",
      title: "SLA",
      content: "Delivery within 48 hours.",
      embedOptions: { mode: "test" },
      runInTenantTx: noOpTx,
    });
    expect(badDocId).toMatchObject({ ok: false });

    const oversized = await addSupplierPolicyDoc({
      orgId: "org_a",
      orgName: "Alpha",
      role: "owner",
      documentId: "sla.md",
      title: "SLA",
      content: "x".repeat(MAX_POLICY_CHARS + 1),
      embedOptions: { mode: "test" },
      runInTenantTx: noOpTx,
    });
    expect(oversized).toMatchObject({ ok: false });

    const headingOnly = await addSupplierPolicyDoc({
      orgId: "org_a",
      orgName: "Alpha",
      role: "admin",
      documentId: "sla.md",
      title: "SLA",
      content: "# Heading Only\n   ",
      embedOptions: { mode: "test" },
      runInTenantTx: noOpTx,
    });
    expect(headingOnly).toMatchObject({ ok: false });

    const created = await addSupplierPolicyDoc({
      orgId: "org_a",
      orgName: "Alpha",
      role: "manager",
      documentId: "delivery-sla.md",
      title: "Delivery SLA",
      content: "Indus Agro delivers within 72 hours.\nMezan Foods delivers within 48 hours.",
      embedOptions: { mode: "test" },
      runInTenantTx: noOpTx,
    });
    expect(created).toEqual({
      ok: true,
      document: {
        orgId: "org_a",
        orgName: "Alpha",
        documentId: "delivery-sla.md",
        title: "Delivery SLA",
        passageCount: 2,
      },
    });
  });
});
