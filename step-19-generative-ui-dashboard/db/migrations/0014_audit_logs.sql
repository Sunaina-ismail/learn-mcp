-- Step 16: Append-only tenant-scoped audit log table with Forced RLS.
-- Stores who invoked which tool, actor type (user vs service), role, outcome,
-- reasonCode, and durationMs — never raw tokens, secrets, or customer PII.

CREATE TABLE IF NOT EXISTS public.audit_logs (
  audit_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service')),
  role TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'confirmation_required', 'error', 'service_run')),
  reason_code TEXT NOT NULL DEFAULT 'ok',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
  ON public.audit_logs (org_id, created_at DESC, audit_id DESC);

-- Least-privilege append-only grants for stockroom_app: SELECT and INSERT only (no UPDATE/DELETE/TRUNCATE).
GRANT SELECT, INSERT ON
  public.audit_logs
TO stockroom_app;

REVOKE ALL ON
  public.audit_logs
FROM PUBLIC;

REVOKE UPDATE, DELETE, TRUNCATE ON
  public.audit_logs
FROM stockroom_app;

REVOKE TRUNCATE ON
  public.audit_logs
FROM neondb_owner;

-- Enable & Force Row-Level Security matching Steps 06-15.
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.audit_logs;
CREATE POLICY tenant_isolation_policy ON public.audit_logs
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
