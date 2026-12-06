-- Step 15: Transactional Outbox for MCP Events (io.modelcontextprotocol/events) with Forced RLS
-- and strictly monotonic BIGSERIAL cursor sequencing to prevent duplicate same-millisecond delivery.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  seq BIGSERIAL NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_name TEXT NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_seq
  ON public.event_outbox (org_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_name_seq
  ON public.event_outbox (org_id, event_name, seq ASC);

-- Least-privilege grants for stockroom_app (including sequence USAGE for BIGSERIAL inserts).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.event_outbox
TO stockroom_app;

GRANT USAGE, SELECT ON SEQUENCE
  public.event_outbox_seq_seq
TO stockroom_app;

REVOKE ALL ON
  public.event_outbox
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.event_outbox
FROM stockroom_app, neondb_owner;

-- Enable & Force Row-Level Security matching Steps 06-14.
ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.event_outbox;
CREATE POLICY tenant_isolation_policy ON public.event_outbox
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
