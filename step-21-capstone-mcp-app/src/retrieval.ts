import { isManagerOrOwner } from "./company";
import type { SqlExecutor } from "./db";
import {
  type EmbedOptions,
  embedTexts,
  POLICY_SIMILARITY_THRESHOLD,
  splitPolicyPassages,
  toPgVectorLiteral,
} from "./embeddings";
import { wrapUntrustedText } from "./security";

export { POLICY_SIMILARITY_THRESHOLD };

export interface CitedPolicyPassage {
  documentId: string;
  documentTitle: string;
  line: number;
  citation: string;
  content: string;
  similarity: number;
}

export interface SearchPolicyResult {
  orgId: string;
  orgName: string;
  query: string;
  threshold: number;
  topSimilarity: number | null;
  abstained: boolean;
  message: string;
  passages: CitedPolicyPassage[];
}

export async function searchSupplierPolicy(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  query: string,
  embedOptions: EmbedOptions,
  options: { limit?: number; threshold?: number } = {},
): Promise<SearchPolicyResult> {
  const limit = options.limit ?? 3;
  const threshold = options.threshold ?? POLICY_SIMILARITY_THRESHOLD;

  const [queryVec] = await embedTexts([query], embedOptions);
  const vecLiteral = toPgVectorLiteral(queryVec!);

  const res = await db.query<{
    document_id: string;
    document_title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `
    SELECT
      pp.document_id,
      pd.title AS document_title,
      pp.line,
      pp.content,
      ROUND((1 - (pp.embedding <=> $1::vector(1024)))::numeric, 4)::FLOAT8 AS similarity
    FROM public.policy_passages pp
    JOIN public.policy_documents pd
      ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
    WHERE pp.org_id = $2
    ORDER BY pp.embedding <=> $1::vector(1024) ASC, pp.document_id ASC, pp.line ASC
    LIMIT $3
    `,
    [vecLiteral, orgId, limit],
  );

  const candidates = res.rows.map((row) => ({
    documentId: String(row.document_id),
    documentTitle: String(row.document_title),
    line: Number(row.line),
    citation: `${String(row.document_id)}:${Number(row.line)}`,
    content: wrapUntrustedText("policy.passage", String(row.content)),
    similarity: Number(row.similarity),
  }));

  const topSimilarity = candidates.length > 0 ? candidates[0]!.similarity : null;
  const matched = candidates.filter((c) => c.similarity >= threshold);

  if (matched.length === 0) {
    return {
      orgId,
      orgName,
      query,
      threshold,
      topSimilarity,
      abstained: true,
      message: `Not covered by "${orgName}" supplier policies (top similarity ${topSimilarity ?? 0} < ${threshold}). Advise checking with a manager — do not guess or invent a rule.`,
      passages: [],
    };
  }

  return {
    orgId,
    orgName,
    query,
    threshold,
    topSimilarity,
    abstained: false,
    message: `Found ${matched.length} supplier policy passage(s) for "${orgName}". Cite every rule used as (documentId:line), e.g. (${matched[0]!.citation}).`,
    passages: matched,
  };
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function addSupplierPolicyDoc(params: {
  orgId: string;
  orgName: string;
  role: string;
  documentId: string;
  title: string;
  content: string;
  embedOptions: EmbedOptions;
  runInTenantTx: <T>(fn: (db: SqlExecutor) => Promise<T>) => Promise<T>;
}) {
  if (!isManagerOrOwner(params.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can update supplier policy documents. Your role in "${params.orgName}" is "${params.role}".`,
    };
  }

  const documentId = params.documentId.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(documentId) || documentId.includes("..")) {
    return {
      ok: false as const,
      error: "Invalid documentId. Use 1-80 characters from letters, numbers, dots, underscores, or hyphens (e.g. 'returns-and-damage.md').",
    };
  }

  let passages;
  try {
    passages = splitPolicyPassages(params.content);
  } catch (err) {
    return {
      ok: false as const,
      error: err instanceof Error ? err.message : "Invalid policy document content.",
    };
  }

  const vectors = await embedTexts(
    passages.map((p) => p.content),
    params.embedOptions,
  );
  const sourceHash = await sha256Hex(params.content);
  const title = params.title.trim();

  await params.runInTenantTx(async (db) => {
    await db.query(
      `
      INSERT INTO public.policy_documents (
        org_id, document_id, title, doc_type, source_hash, passage_count, updated_at
      )
      VALUES ($1, $2, $3, 'supplier_policy', $4, $5, NOW())
      ON CONFLICT (org_id, document_id) DO UPDATE SET
        title = EXCLUDED.title,
        source_hash = EXCLUDED.source_hash,
        passage_count = EXCLUDED.passage_count,
        updated_at = NOW()
      `,
      [params.orgId, documentId, title, sourceHash, passages.length],
    );

    await db.query(
      `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
      [params.orgId, documentId],
    );

    for (let i = 0; i < passages.length; i++) {
      const passage = passages[i]!;
      const vecLiteral = toPgVectorLiteral(vectors[i]!);
      await db.query(
        `
        INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
        VALUES ($1, $2, $3, $4, $5::vector(1024))
        `,
        [params.orgId, documentId, passage.line, passage.content, vecLiteral],
      );
    }
  });

  return {
    ok: true as const,
    document: {
      orgId: params.orgId,
      orgName: params.orgName,
      documentId,
      title,
      passageCount: passages.length,
    },
  };
}
