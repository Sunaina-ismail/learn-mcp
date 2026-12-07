-- Step 20 hardening: synchronize authoritative Stripe subscription lifecycle status
-- and same-second event tie-breaker ID on public.tenants.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS stripe_subscription_status TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS last_stripe_event_id TEXT;
