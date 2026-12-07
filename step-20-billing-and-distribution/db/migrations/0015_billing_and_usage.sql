-- Step 20: Billing plans, Stripe Checkout tracking, idempotent webhook log, and narrow lookup with Forced RLS.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  ADD COLUMN IF NOT EXISTS plan_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS last_stripe_event_created BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  target_plan TEXT NOT NULL CHECK (target_plan IN ('pro', 'team')),
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  stripe_subscription_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, session_id)
);

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_created BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);

-- Narrow lookup table mapping opaque Stripe session/subscription IDs (`session:<id>`, `sub:<id>`) to org_id.
-- Protected by Forced RLS: tenant transactions only see their own org_id; webhook requests only query the exact key set in `app.stripe_lookup_key`.
CREATE TABLE IF NOT EXISTS public.stripe_session_lookup (
  lookup_key TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.stripe_checkout_sessions,
  public.stripe_webhook_events,
  public.stripe_session_lookup
TO stockroom_app;

REVOKE ALL ON
  public.stripe_checkout_sessions,
  public.stripe_webhook_events,
  public.stripe_session_lookup
FROM PUBLIC;

REVOKE TRUNCATE ON
  public.stripe_checkout_sessions,
  public.stripe_webhook_events,
  public.stripe_session_lookup
FROM stockroom_app, neondb_owner;

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.stripe_checkout_sessions;
CREATE POLICY tenant_isolation_policy ON public.stripe_checkout_sessions
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation_policy ON public.stripe_webhook_events
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.stripe_session_lookup ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_session_lookup FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.stripe_session_lookup;
CREATE POLICY tenant_isolation_policy ON public.stripe_session_lookup
  AS PERMISSIVE
  FOR ALL
  TO stockroom_app, neondb_owner
  USING (
    org_id = NULLIF(current_setting('app.tenant_id', true), '')
    OR (
      NULLIF(current_setting('app.tenant_id', true), '') IS NULL
      AND lookup_key = NULLIF(current_setting('app.stripe_lookup_key', true), '')
    )
  )
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
