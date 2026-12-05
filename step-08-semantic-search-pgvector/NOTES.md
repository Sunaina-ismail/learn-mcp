Live MCP URL: `https://learn-mcp-step-08.sunaina-ismail.workers.dev/mcp`

# Step 08 — Search by Meaning with pgvector: Answers That Cite or Abstain (`learn-mcp-step-08`)

Step 08 adds tenant-isolated semantic search powered by **Neon pgvector** and **Cloudflare Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions)** on top of Step 07's multi-tenant architecture. Every policy answer cites exact `(documentId:line)` rules or abstains below the similarity threshold, product lookup combines semantic meaning with exact SKU/keyword hybrid matching, and `evals/retrieval.json` gates every change in CI.

---

## 1. Schema, Forced RLS & Why One Embedding Model Is Mandatory

- **Migrations:**
  - `db/migrations/0007_pgvector_policies.sql`: enables `vector`, creates `public.policy_documents (org_id, document_id, ...)` and `public.policy_passages (org_id, document_id, line, content, embedding vector(1024))` with composite `(org_id, ...)` keys, adds `description` + `description_embedding vector(1024)` to `public.products`, grants least-privilege CRUD to `stockroom_app`, revokes `TRUNCATE`, and enforces `ENABLE` + `FORCE ROW LEVEL SECURITY` (`org_id = NULLIF(current_setting('app.tenant_id', true), '')`).
  - `db/migrations/0008_pgvector_hnsw_index.sql`: adds `idx_policy_passages_embedding_hnsw` and `idx_products_description_embedding_hnsw` using `vector_cosine_ops` (`WITH (m = 16, ef_construction = 64)`).
- **Same model invariant (`@cf/baai/bge-m3`, 1,024 dims):** Stored passages and incoming questions must be embedded by the exact same model because cosine distance (`<=>`) compares coordinates inside one shared vector space. Vectors from a different model (or wrong dimension count) point into unrelated coordinate axes, producing meaningless similarities; `validateVector()` in `src/embeddings.ts` fails loudly unless every vector has exactly **1,024 finite numbers**.
- **Offline test embedder (`EMBED_MODE=test`):** Produces deterministic 1,024-dimensional unit vectors with zero network calls for `npm test` and GitHub Actions CI ([`.github/workflows/step-08-ci.yml`](../.github/workflows/step-08-ci.yml)).

---

## 2. MCP Tools Added

1. **`search_sales_policy`** (`readOnlyHint: true`): embeds the natural-language question, searches only the signed-in company's passages inside `routeForTenant()` (`forTenant` + `set_config('app.tenant_id', ...)`), returns up to 3 passages with `documentId`, `line`, `citation`, and `similarity`, or returns `abstained: true` with `passages: []` when top similarity is below threshold **`0.55`**.
2. **`find_products`** (`readOnlyHint: true`): searches active products in the signed-in company by combining `description_embedding` cosine similarity with full-text / exact SKU boost (`hybrid`) so both descriptive queries (`"something for keeping vaccines cold"`) and exact SKUs (`"SKU-TURM-500G"`) retrieve the right item.
3. **`add_policy_document`** (`readOnlyHint: false`, `destructiveHint: true`, Admin/Owner only): validates `documentId` and max size (`16,000` chars / `60` rules), splits into one passage per rule preserving 1-based file line numbers, embeds via `env.AI` (`@cf/baai/bge-m3`), and atomically replaces the prior document version in one Postgres transaction. Members receive `403 Forbidden`.

---

## 3. Retrieval Evaluation & Threshold Tuning (`evals/retrieval.json`)

| Metric | Live `@cf/baai/bge-m3` (`threshold = 0.55`) | Offline `EMBED_MODE=test` (`threshold = 0.55`) |
| --- | --- | --- |
| **Found in top three** | **10 / 10** (all 10 ranked #1; sims `0.6511`–`0.8300`) | **10 / 10** (all 10 ranked #1; sims `0.5680`–`0.8959`) |
| **Correct abstentions** | **2 / 2** (`0.4010`, `0.4951`) | **2 / 2** (`0.0830`, `0.0740`) |
| **SKU top-1 (vector → hybrid)** | **3 / 3** (`0.5799`–`0.6629`) → **3 / 3** (`1.0000`) | **3 / 3** (`0.1509`–`0.4758`) → **3 / 3** (`0.7009`–`1.0000`) |

- **Why threshold was tuned from `0.45` to `0.55`:** Under real `@cf/baai/bge-m3`, the off-topic fuel/mileage question (`co_b_offtopic_mileage`) scored `0.4951` against `"carrier proof of loss"` (`returns.md:4`), causing 1/2 abstentions at `0.45`. Raising the threshold to **`0.55`** cleanly rejects both off-topic questions (`0.4010`, `0.4951`) while keeping a wide safety margin below the lowest in-domain passage (`0.6511`).
- **Why hybrid search helps product codes:** In the offline comparison, `SKU-TURM-500G` scored only `0.1509` with vector similarity alone (below `PRODUCT_SIMILARITY_THRESHOLD = 0.30`), whereas adding exact SKU + `ts_rank_cd` lexical scoring lifted all 3 SKU lookups to `0.70`–`1.00`.

---

## 4. `EXPLAIN`, HNSW Index, and Cost per 1,000 Passages

- **Observed `EXPLAIN (ANALYZE, BUFFERS)` on Neon (`db/explain-pgvector.ts`):**
  - Before `0008_pgvector_hnsw_index.sql`: `Bitmap Index Scan on policy_passages_pkey` → `Sort Method: top-N heapsort Memory: 26kB`, `Execution Time: 0.235 ms` (`11` tenant rows, `Buffers: shared hit=57`).
  - After `0008_pgvector_hnsw_index.sql`: `Seq Scan on policy_passages pp` + RLS One-Time Filter (`Execution Time: 0.145 ms`); with `enable_seqscan = off`, `Bitmap Index Scan on policy_passages_pkey` (`Execution Time: 0.201 ms`).
  - **When HNSW starts to matter:** At 11 rows per tenant (44 rows total), exact scanning takes ~`0.15 ms` with 100% exact recall, so Postgres properly skips the HNSW graph. Once a tenant or table reaches **thousands to tens of thousands of passages** (where exact distance + sort grows linearly across dozens/hundreds of heap pages), HNSW keeps top-K cosine lookups sub-millisecond in exchange for small approximate-nearest-neighbour recall trade-offs and index RAM.
- **Estimated Storage & Workers AI Cost per 1,000 Passages:**
  - **Neon Postgres storage:** `1,024 × 4` bytes + 8-byte header = `4,104` bytes per raw vector (`~4.1 MB` per 1,000 vectors), plus tuple headers/text (`~0.2–0.4 MB`) and `m = 16` HNSW index overhead (`~6–8 MB`), totaling roughly **`10–12 MB` per 1,000 passages**.
  - **Workers AI (`@cf/baai/bge-m3`):** Uses `1,075` Neurons per 1M input tokens (`~$0.012` / 1M tokens beyond the 10,000 free Neurons/day allowance). At ~30 tokens per rule passage, **1,000 passages = ~30,000 tokens ≈ 32 Neurons** (`< 0.4%` of one day's free allowance, or `~$0.00036` paid).

---

## 5. Verification Commands

```bash
npm run db:migrate:all      # Applies 0001..0008 to shared + enterprise Neon DBs
npm run db:verify-rls       # Verifies Forced RLS + 3 Planted Bugs on policy & sales tables
npm run typecheck           # wrangler types && tsc
npm test                    # Vitest workerd suite (5/5 tests across index + tenancy isolation)
EMBED_MODE=test npm run eval:retrieval  # Offline CI retrieval gate (10/10 citations, 2/2 abstentions)
```

---

## 6. Project Defence Video

- _To be added after recording_

---

## 7. Dedicated Auth & Cache Bindings

- **D1 (`DB`):** `learn-mcp-step-08-auth` (`a18df5fb-bcc8-4ae2-9aa9-bff0efede36d`)
- **KV (`TENANT_KV`):** `learn-mcp-step-08-kv` (`9f735a3f2f84423989bac226c67d9024`)

---

## Reflection

- **Learned:** Search by meaning only works safely when stored passages and user questions use the same embedding model (`@cf/baai/bge-m3`, 1,024 dimensions), stay inside each company's Postgres RLS transaction, return exact `documentId:line` citations, and abstain below the threshold instead of guessing.
- **Hard:** Tuning the similarity threshold to `0.55` so off-topic questions abstain while real policy questions still match, and adding lexical/SKU boost in `find_products` so exact product codes still rank #1.
- **Next on my own:** Next I will add MCP Apps interactive UI on top of this same tenant-isolated server, while keeping every retrieval eval and cross-tenant check green.
