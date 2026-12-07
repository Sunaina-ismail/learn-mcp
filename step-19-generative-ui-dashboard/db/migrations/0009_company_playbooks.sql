-- Step 10: Per-company playbook settings stored as plain data with Forced RLS.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 500),
  product_terms TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 500),
  sign_off_steps TEXT NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 500),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Least-privilege grants for stockroom_app (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.company_playbooks
TO stockroom_app;

REVOKE ALL ON
  public.company_playbooks
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.company_playbooks
FROM stockroom_app, neondb_owner;

-- Enable & Force Row-Level Security matching Steps 06-08.
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.company_playbooks;
CREATE POLICY tenant_isolation_policy ON public.company_playbooks
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
