-- Step 12: Background bulk order imports with Queues, Forced RLS, and SQL idempotency.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_num INTEGER CHECK (import_row_num IS NULL OR import_row_num > 0);

CREATE UNIQUE INDEX IF NOT EXISTS orders_import_idempotency_idx
  ON public.orders (org_id, import_id, import_row_num)
  WHERE import_id IS NOT NULL AND import_row_num IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.order_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  refused_reason TEXT,
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  total_batches INTEGER NOT NULL CHECK (total_batches > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.order_import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_num INTEGER NOT NULL CHECK (row_num > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'refused')),
  order_id TEXT,
  error_message TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_num),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.order_imports (org_id, import_id)
    ON DELETE CASCADE
);

-- Least-privilege grants for stockroom_app (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.order_imports,
  public.order_import_rows
TO stockroom_app;

REVOKE ALL ON
  public.order_imports,
  public.order_import_rows
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.order_imports,
  public.order_import_rows
FROM stockroom_app, neondb_owner;

-- Enable & Force Row-Level Security matching Steps 06-10.
ALTER TABLE public.order_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.order_imports;
CREATE POLICY tenant_isolation_policy ON public.order_imports
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.order_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.order_import_rows;
CREATE POLICY tenant_isolation_policy ON public.order_import_rows
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
