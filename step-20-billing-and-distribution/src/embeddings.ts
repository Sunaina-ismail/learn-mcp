export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const POLICY_SIMILARITY_THRESHOLD = 0.55;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.3;
export const MAX_POLICY_CHARS = 16_000;
export const MAX_POLICY_PASSAGES = 60;

export interface EmbedOptions {
  mode?: string;
  ai?: Ai;
  accountId?: string;
  apiToken?: string;
  proxyUrl?: string;
}

export interface PolicyPassage {
  line: number;
  content: string;
}

/**
 * Validates that a candidate vector has exactly 1,024 finite numbers.
 * Fails loudly so mismatched model outputs never silently corrupt pgvector storage.
 */
export function validateVector(
  raw: unknown,
  expectedDimensions = EMBEDDING_DIMENSIONS,
): number[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Expected embedding array, received ${typeof raw}.`);
  }
  if (raw.length !== expectedDimensions) {
    throw new Error(
      `Expected embedding vector of ${expectedDimensions} dimensions, got ${raw.length}.`,
    );
  }
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(
        `Invalid non-finite embedding coordinate at index ${i}: ${String(val)}.`,
      );
    }
  }
  return raw as number[];
}

export function normalizeVector(vector: readonly number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!;
    normSq += v * v;
  }
  if (normSq === 0) {
    const fallback = new Array<number>(vector.length).fill(0);
    fallback[0] = 1;
    return fallback;
  }
  const invNorm = 1 / Math.sqrt(normSq);
  return vector.map((v) => Number((v * invNorm).toFixed(7)));
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}.`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function toPgVectorLiteral(vector: readonly number[]): string {
  const valid = validateVector([...vector]);
  return `[${valid.join(",")}]`;
}

// Concept clusters for offline deterministic test embeddings (dims 0..63),
// letting CI and unit tests verify paraphrase matching and abstention without network access.
const TEST_CONCEPT_CLUSTERS: ReadonlyArray<readonly RegExp[]> = [
  [/\b(discount|discounts|rebate|rebates|markdown|promo|promotional|off|percent|%)\b/],
  [/\b(new|first|introductory|welcome|first-time|starter)\b/],
  [/\b(volume|bulk|wholesale|cases|cartons|tier)\b/],
  [/\b(manager|director|approve|approved|approval|sign-off|authorized|cap|limit|prohibited)\b/],
  [/\b(return|returns|returned|returnable|refund|refunds|credit|exchange|non-returnable|non-refundable)\b/],
  [/\b(opened|open|seal|sealed|unopened|tamper|broken|partially)\b/],
  [/\b(damaged|damage|spoiled|defective|transit|replacement|claim|photos|carrier)\b/],
  [/\b(net-30|net-15|net|invoice|invoices|billing|payment|terms|overdue|unpaid|late|penalty)\b/],
  [/\b(credit|credit-limit|upfront|advance|cash-on-delivery|cod|hold)\b/],
  [/\b(cold|cool|cooler|cooling|chilled|vaccine|vaccines|insulin|biologics|refrigerat|freezer|ice|gel|insulated|temperature|thermal|2c|8c)\b/],
  [/\b(rice|basmati|grain|grains|biryani|pulao)\b/],
  [/\b(flour|atta|wheat|chapati|roti|baking|dough)\b/],
  [/\b(lentil|lentils|masoor|dal|daal|protein|pulse|pulses)\b/],
  [/\b(sugar|cane|sweetener|sweet)\b/],
  [/\b(oil|sunflower|cooking|frying|liquid)\b/],
  [/\b(ghee|butter|clarified|dairy)\b/],
  [/\b(turmeric|haldi|spice|spices|organic|curcumin|curry)\b/],
  [/\b(cumin|jeera|zeera|roasted|seed|seeds)\b/],
  [/\b(tea|assam|chai|black|beverage|brew)\b/],
  [/\b(coffee|beans|espresso|roast|caffeine)\b/],
];

const CONCEPT_DIM_START = 0;
const HASH_DIM_START = 128;
const HASH_DIM_SPAN = EMBEDDING_DIMENSIONS - HASH_DIM_START;

function fnv1aHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function stemToken(token: string): string {
  if (token.length <= 4) return token;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("ies") && token.length > 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

/**
 * Deterministic 1,024-dimensional test embedder requiring zero network calls.
 * Selected when EMBED_MODE=test in unit tests and CI.
 */
export function deterministicTestEmbed(texts: readonly string[]): number[][] {
  return texts.map((rawText) => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const normalized = rawText.toLowerCase();

    for (let c = 0; c < TEST_CONCEPT_CLUSTERS.length; c++) {
      const patterns = TEST_CONCEPT_CLUSTERS[c]!;
      if (patterns.some((re) => re.test(normalized))) {
        const baseIdx = CONCEPT_DIM_START + c * 4;
        vec[baseIdx] = (vec[baseIdx] ?? 0) + 2.4;
        vec[baseIdx + 1] = (vec[baseIdx + 1] ?? 0) + 1.2;
      }
    }

    const tokens = normalized
      .replace(/[^a-z0-9%-\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const stem = stemToken(tok);
      const h1 = fnv1aHash(stem);
      const idx1 = HASH_DIM_START + (h1 % HASH_DIM_SPAN);
      const sign1 = (h1 & 1) === 0 ? 1 : -1;
      vec[idx1] = (vec[idx1] ?? 0) + sign1 * 0.85;

      if (i + 1 < tokens.length) {
        const bigram = `${stem}_${stemToken(tokens[i + 1]!)}`;
        const h2 = fnv1aHash(bigram);
        const idx2 = HASH_DIM_START + (h2 % HASH_DIM_SPAN);
        const sign2 = (h2 & 1) === 0 ? 1 : -1;
        vec[idx2] = (vec[idx2] ?? 0) + sign2 * 0.55;
      }
    }

    return validateVector(normalizeVector(vec));
  });
}

async function embedWithWorkersAiBinding(
  ai: Ai,
  texts: readonly string[],
): Promise<number[][]> {
  const response = (await ai.run(EMBEDDING_MODEL, {
    text: [...texts],
  })) as { data?: unknown };

  if (!response || !Array.isArray(response.data)) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned unexpected payload without data array.`,
    );
  }
  if (response.data.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} expected ${texts.length} vector(s), got ${response.data.length}.`,
    );
  }

  return response.data.map((row) => validateVector(row));
}

async function embedWithCloudflareRest(
  accountId: string,
  apiToken: string,
  texts: readonly string[],
): Promise<number[][]> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: [...texts] }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Cloudflare Workers AI REST error (${res.status}): ${body.slice(0, 300)}`,
    );
  }

  const payload = (await res.json()) as {
    success?: boolean;
    result?: { data?: unknown };
    errors?: Array<{ message?: string }>;
  };

  if (!payload.success || !Array.isArray(payload.result?.data)) {
    const msg =
      payload.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
      "missing result.data";
    throw new Error(`Workers AI REST call failed: ${msg}`);
  }

  if (payload.result.data.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} expected ${texts.length} vector(s), got ${payload.result.data.length}.`,
    );
  }

  return payload.result.data.map((row) => validateVector(row));
}

/**
 * Generates 1,024-dimensional embeddings for passages or queries using either
 * the deterministic offline test embedder (`EMBED_MODE=test`), the Cloudflare
 * Workers AI binding (`@cf/baai/bge-m3`), or the Cloudflare REST API for CLI scripts.
 */
export async function embedTexts(
  texts: readonly string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const mode = (options.mode ?? (typeof process !== "undefined" ? process.env.EMBED_MODE : undefined) ?? "")
    .trim()
    .toLowerCase();

  if (mode === "test") {
    return deterministicTestEmbed(texts);
  }

  if (options.ai) {
    return embedWithWorkersAiBinding(options.ai, texts);
  }

  const accountId =
    options.accountId?.trim() ||
    (typeof process !== "undefined" ? process.env.CLOUDFLARE_ACCOUNT_ID?.trim() : "");
  const apiToken =
    options.apiToken?.trim() ||
    (typeof process !== "undefined"
      ? process.env.WORKERS_AI_API_TOKEN?.trim() || process.env.CLOUDFLARE_API_TOKEN?.trim()
      : "");

  if (accountId && apiToken) {
    return embedWithCloudflareRest(accountId, apiToken, texts);
  }

  const proxyUrl =
    options.proxyUrl?.trim() ||
    (typeof process !== "undefined" ? process.env.WORKERS_AI_PROXY_URL?.trim() : "");
  if (proxyUrl) {
    const res = await fetch(proxyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: [...texts] }),
    });
    if (!res.ok) {
      throw new Error(`Workers AI local proxy error (${res.status}).`);
    }
    const payload = (await res.json()) as { data?: unknown };
    if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error("Workers AI local proxy returned unexpected vector count.");
    }
    return payload.data.map((row) => validateVector(row));
  }

  throw new Error(
    "Embedding configuration missing: supply Workers AI binding (`AI`), CLOUDFLARE_ACCOUNT_ID + WORKERS_AI_API_TOKEN, or set EMBED_MODE=test.",
  );
}

/**
 * Splits a markdown/numbered policy document into one passage per rule while
 * preserving exact 1-based line numbers for verifiable citations.
 */
export function splitPolicyPassages(rawContent: string): PolicyPassage[] {
  const normalized = rawContent.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    throw new Error("Policy document cannot be empty.");
  }
  if (normalized.length > MAX_POLICY_CHARS) {
    throw new Error(
      `Policy document is too large (${normalized.length} chars; maximum is ${MAX_POLICY_CHARS}). Split it into smaller documents.`,
    );
  }

  const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
  const passages: PolicyPassage[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    // Keep 1-based file line count intact, but do not index bare markdown headings as rules.
    if (/^#{1,6}\s+/.test(trimmed)) continue;

    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }

  if (passages.length === 0) {
    throw new Error(
      "Policy document must contain at least one rule line below any headings.",
    );
  }
  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new Error(
      `Policy document has too many passages (${passages.length}; maximum is ${MAX_POLICY_PASSAGES}).`,
    );
  }

  return passages;
}
