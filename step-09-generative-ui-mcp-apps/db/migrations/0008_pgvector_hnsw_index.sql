-- Step 08: Add HNSW cosine distance indexes for larger catalogs and multi-thousand-passage tables.
-- At small tenant sizes (11 passages), Postgres intentionally chooses exact scan + top-N sort;
-- once tenants reach thousands of passages, HNSW keeps top-K nearest-neighbour queries sub-millisecond.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

ANALYZE public.policy_passages;
ANALYZE public.products;
