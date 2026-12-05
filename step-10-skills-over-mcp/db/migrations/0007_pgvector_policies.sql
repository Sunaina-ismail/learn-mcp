-- Step 08: Enable pgvector, add tenant-scoped policy_documents and policy_passages,
-- add product description + description_embedding column, and enforce Forced RLS.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_hash TEXT NOT NULL DEFAULT '',
  passage_count INTEGER NOT NULL DEFAULT 0 CHECK (passage_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Least-privilege grants for stockroom_app (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.policy_documents,
  public.policy_passages
TO stockroom_app;

REVOKE ALL ON
  public.policy_documents,
  public.policy_passages
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.policy_documents,
  public.policy_passages
FROM stockroom_app, neondb_owner;

-- Enable & Force Row-Level Security on both policy tables (same pattern as Steps 06-07).
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.policy_documents;
CREATE POLICY tenant_isolation_policy ON public.policy_documents
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.policy_passages;
CREATE POLICY tenant_isolation_policy ON public.policy_passages
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
