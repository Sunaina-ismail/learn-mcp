-- Step 07: Tenant isolation routing table and per-company settings with Forced RLS.

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  db_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'PKR', 'EUR', 'GBP')),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold_cents INTEGER NOT NULL DEFAULT 100000 CHECK (sales_threshold_cents > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Least-privilege grants for stockroom_app (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.tenants,
  public.company_settings
TO stockroom_app;

REVOKE ALL ON
  public.tenants,
  public.company_settings
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.tenants,
  public.company_settings
FROM stockroom_app, neondb_owner;

-- Enable & Force Row-Level Security on both tables.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.tenants;
CREATE POLICY tenant_isolation_policy ON public.tenants
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.company_settings;
CREATE POLICY tenant_isolation_policy ON public.company_settings
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
