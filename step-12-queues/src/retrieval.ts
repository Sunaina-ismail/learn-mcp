import { isAdminOrOwner } from "./company";
import type { SqlExecutor } from "./db";
import {
  type EmbedOptions,
  embedTexts,
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  splitPolicyPassages,
  toPgVectorLiteral,
} from "./embeddings";

export { POLICY_SIMILARITY_THRESHOLD, PRODUCT_SIMILARITY_THRESHOLD };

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

export interface ProductMatch {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  priceUsd: number;
  description: string;
  similarity: number;
}

export interface FindProductsResult {
  orgId: string;
  orgName: string;
  query: string;
  threshold: number;
  abstained: boolean;
  message: string;
  products: ProductMatch[];
}

export async function searchSalesPolicy(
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
    content: String(row.content),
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
      message: `Not covered by "${orgName}" sales policies (top similarity ${topSimilarity ?? 0} is below threshold ${threshold}). Tell the user clearly that the sales policies do not cover this question and advise checking with a manager — do not guess or invent a rule.`,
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
    message: `Found ${matched.length} policy passage(s) for "${orgName}". Answer using only these passages and cite every rule used as (documentId:line), e.g. (${matched[0]!.citation}).`,
    passages: matched,
  };
}

export async function findProductsByMeaning(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  query: string,
  embedOptions: EmbedOptions,
  options: { limit?: number; threshold?: number } = {},
): Promise<FindProductsResult> {
  const limit = options.limit ?? 5;
  const threshold = options.threshold ?? PRODUCT_SIMILARITY_THRESHOLD;

  const [queryVec] = await embedTexts([query], embedOptions);
  const vecLiteral = toPgVectorLiteral(queryVec!);

  // Hybrid retrieval: combine pgvector cosine similarity with full-text + exact SKU matching
  // so both meaning queries ("keep vaccines cold") and exact codes ("SKU-COOL-VAC20") rank accurately.
  const res = await db.query<{
    product_id: string;
    sku: string;
    product_name: string;
    category_name: string;
    current_price_cents: number;
    description: string;
    vector_similarity: number;
    lex_score: number;
    combined_score: number;
  }>(
    `
    WITH scored AS (
      SELECT
        p.product_id,
        p.sku,
        p.product_name,
        c.category_name,
        p.current_price_cents,
        p.description,
        ROUND((1 - (p.description_embedding <=> $1::vector(1024)))::numeric, 4)::FLOAT8 AS vector_similarity,
        (
          CASE
            WHEN UPPER(p.sku) = UPPER($4) OR UPPER($4) LIKE '%' || UPPER(p.sku) || '%' THEN 0.55
            WHEN ts_rank_cd(
              to_tsvector('simple', p.sku || ' ' || p.product_name || ' ' || p.description),
              plainto_tsquery('simple', $4)
            ) > 0 THEN LEAST(
              0.25,
              ts_rank_cd(
                to_tsvector('simple', p.sku || ' ' || p.product_name || ' ' || p.description),
                plainto_tsquery('simple', $4)
              ) * 0.25
            )
            ELSE 0
          END
        )::FLOAT8 AS lex_score
      FROM public.products p
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $2
        AND p.is_active = TRUE
        AND p.description_embedding IS NOT NULL
    )
    SELECT
      product_id,
      sku,
      product_name,
      category_name,
      current_price_cents,
      description,
      vector_similarity,
      lex_score,
      ROUND(LEAST(1.0, vector_similarity + lex_score)::numeric, 4)::FLOAT8 AS combined_score
    FROM scored
    ORDER BY combined_score DESC, vector_similarity DESC, product_name ASC
    LIMIT $3
    `,
    [vecLiteral, orgId, limit, query.trim()],
  );

  const products = res.rows
    .map((row) => ({
      productId: String(row.product_id),
      sku: String(row.sku),
      productName: String(row.product_name),
      categoryName: String(row.category_name),
      priceUsd: Number((Number(row.current_price_cents) / 100).toFixed(2)),
      description: String(row.description),
      similarity: Number(row.combined_score),
    }))
    .filter((p) => p.similarity >= threshold);

  if (products.length === 0) {
    return {
      orgId,
      orgName,
      query,
      threshold,
      abstained: true,
      message: `No active products in "${orgName}" matched "${query}" above similarity ${threshold}. Tell the user no matching product was found in their catalog.`,
      products: [],
    };
  }

  return {
    orgId,
    orgName,
    query,
    threshold,
    abstained: false,
    message: `Found ${products.length} matching product(s) in "${orgName}". Cite the SKU and product name in your response.`,
    products,
  };
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function addPolicyDocumentForTenant(params: {
  orgId: string;
  orgName: string;
  role: string;
  documentId: string;
  title: string;
  content: string;
  embedOptions: EmbedOptions;
  runInTenantTx: <T>(fn: (db: SqlExecutor) => Promise<T>) => Promise<T>;
}) {
  if (!isAdminOrOwner(params.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only company admins or owners can add or update policy documents. Your role in "${params.orgName}" is "${params.role}".`,
    };
  }

  const documentId = params.documentId.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(documentId) || documentId.includes("..")) {
    return {
      ok: false as const,
      error:
        "Invalid documentId. Use 1-80 characters from letters, numbers, dots, underscores, or hyphens (for example 'shipping.md').",
    };
  }

  let passages;
  try {
    passages = splitPolicyPassages(params.content);
  } catch (err) {
    return {
      ok: false as const,
      error: err instanceof Error ? err.message : "Invalid policy document.",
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
        org_id, document_id, title, source_hash, passage_count, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, NOW())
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
      linesIndexed: passages.map((p) => p.line),
    },
  };
}
