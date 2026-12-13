-- Verify connector role hardening & enforce Forced Row-Level Security on every table.

DO $$
DECLARE
  v_role RECORD;
  v_member_count INT;
BEGIN
  SELECT rolname, rolsuper, rolinherit, rolbypassrls, rolcanlogin
  INTO v_role
  FROM pg_roles
  WHERE rolname = 'stockroom_app';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required least-privilege role "stockroom_app" does not exist. Run npm run role:create first.';
  END IF;

  IF NOT v_role.rolcanlogin THEN
    RAISE EXCEPTION 'Role "stockroom_app" must allow LOGIN.';
  END IF;
  IF v_role.rolsuper THEN
    RAISE EXCEPTION 'Role "stockroom_app" MUST NOT be a superuser.';
  END IF;
  IF v_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role "stockroom_app" MUST have NOBYPASSRLS.';
  END IF;
  IF v_role.rolinherit THEN
    RAISE EXCEPTION 'Role "stockroom_app" MUST have NOINHERIT.';
  END IF;

  SELECT COUNT(*) INTO v_member_count
  FROM pg_auth_members am
  JOIN pg_roles r ON r.oid = am.member
  WHERE r.rolname = 'stockroom_app';

  IF v_member_count > 0 THEN
    RAISE EXCEPTION 'Role "stockroom_app" must not belong to any other role (found % memberships).', v_member_count;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Revoke all default & dangerous privileges before granting explicit per-table access.
REVOKE ALL ON
  public.tenants,
  public.company_settings,
  public.suppliers,
  public.products,
  public.stock_movements,
  public.purchase_orders,
  public.purchase_order_lines,
  public.policy_documents,
  public.policy_passages,
  public.inventory_imports,
  public.inventory_import_errors,
  public.audit_logs
FROM PUBLIC, stockroom_app;

REVOKE TRUNCATE ON
  public.tenants,
  public.company_settings,
  public.suppliers,
  public.products,
  public.stock_movements,
  public.purchase_orders,
  public.purchase_order_lines,
  public.policy_documents,
  public.policy_passages,
  public.inventory_imports,
  public.inventory_import_errors,
  public.audit_logs
FROM PUBLIC, stockroom_app;

-- Mutable business tables: standard CRUD scoped by Forced RLS.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.tenants,
  public.company_settings,
  public.suppliers,
  public.products,
  public.purchase_orders,
  public.purchase_order_lines,
  public.policy_documents,
  public.policy_passages,
  public.inventory_imports,
  public.inventory_import_errors
TO stockroom_app;

-- Immutable history / ledger tables: INSERT + SELECT ONLY (never UPDATE or DELETE).
GRANT SELECT, INSERT ON
  public.stock_movements,
  public.audit_logs
TO stockroom_app;

-- Enable & FORCE RLS on every single tenant-owned table.
DO $$
DECLARE
  t TEXT;
  tbls TEXT[] := ARRAY[
    'tenants',
    'company_settings',
    'suppliers',
    'products',
    'stock_movements',
    'purchase_orders',
    'purchase_order_lines',
    'policy_documents',
    'policy_passages',
    'inventory_imports',
    'inventory_import_errors',
    'audit_logs'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t
    );
  END LOOP;
END
$$;
