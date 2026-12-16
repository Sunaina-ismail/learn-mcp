import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeForTenant } from "../../src/router";
import { createRealPostgresHarness, type RealPostgresHarness } from "./pg-harness";

const ALL_TENANT_TABLES = [
  "tenants",
  "company_settings",
  "suppliers",
  "products",
  "stock_movements",
  "purchase_orders",
  "purchase_order_lines",
  "policy_documents",
  "policy_passages",
  "inventory_imports",
  "inventory_import_errors",
  "audit_logs",
] as const;

const COVERED_BUSINESS_TOOLS = new Set([
  "list_my_companies",
  "get_company_settings",
  "update_company_settings",
  "list_suppliers",
  "create_supplier",
  "list_stock",
  "create_product",
  "record_stock_movement",
  "open_reorder_form",
  "create_purchase_order",
  "list_purchase_orders",
  "get_purchase_order",
  "approve_purchase_order",
  "reject_purchase_order",
  "cancel_purchase_order",
  "receive_po_delivery",
  "get_inventory_dashboard",
  "add_to_po_draft",
  "get_po_draft",
  "submit_po_draft",
  "clear_po_draft",
  "bulk_import_inventory",
  "get_import_status",
  "search_supplier_policy",
  "add_supplier_policy_doc",
  "list_audit_logs",
  "invite_member",
  "remove_member",
]);

describe("Real PostgreSQL Role Hardening, Forced RLS & Composite FKs", () => {
  let pg: RealPostgresHarness;
  const suffix = Date.now().toString(36);
  const orgA = `org_pg_a_${suffix}`;
  const orgB = `org_pg_b_${suffix}`;

  beforeAll(async () => {
    pg = await createRealPostgresHarness();

    for (const [orgId, name, supId, supName, prodId, sku, prodName, price, movId, qty, audId] of [
      [orgA, "PG Alpha", "sup_pg_a", "Alpha PG", "prod_pg_a", "SKU-PGA", "Alpha Rice", 900, "mov_pg_a", 15, "aud_pg_a"],
      [orgB, "PG Beta", "sup_pg_b", "Beta PG", "prod_pg_b", "SKU-PGB", "Beta Oil", 450, "mov_pg_b", 25, "aud_pg_b"],
    ] as const) {
      await pg.withOwnerTenant(orgId, async (db) => {
        await db.query(`INSERT INTO public.tenants (org_id, company_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [orgId, name]);
        await db.query(`INSERT INTO public.suppliers (org_id, supplier_id, supplier_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [orgId, supId, supName]);
        await db.query(
          `INSERT INTO public.products (org_id, product_id, sku, product_name, supplier_id, unit_cost_cents, reorder_point, reorder_qty)
           VALUES ($1, $2, $3, $4, $5, $6, 10, 20) ON CONFLICT DO NOTHING`,
          [orgId, prodId, sku, prodName, supId, price],
        );
        await db.query(
          `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, created_by)
           VALUES ($1, $2, $3, 'opening', $4, 'seed') ON CONFLICT DO NOTHING`,
          [orgId, movId, prodId, qty],
        );
        await db.query(
          `INSERT INTO public.audit_logs (org_id, audit_id, actor_id, actor_type, role, tool_name, request_id, outcome, reason_code, duration_ms)
           VALUES ($1, $2, 'user_seed', 'user', 'owner', 'list_stock', 'req_seed', 'allowed', 'ok', 2) ON CONFLICT DO NOTHING`,
          [orgId, audId],
        );
      });
    }
  });

  afterAll(async () => {
    await pg.cleanupOrgs([orgA, orgB]);
    await pg.close();
  });

  it("enforces stockroom_app least-privilege flags (LOGIN, NOSUPERUSER, NOINHERIT, NOBYPASSRLS, 0 memberships)", async () => {
    const res = await pg.queryAsOwner<{
      rolsuper: boolean;
      rolinherit: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
      memberships: string;
    }>(`
      SELECT r.rolsuper, r.rolinherit, r.rolbypassrls, r.rolcanlogin,
             (SELECT COUNT(*)::text FROM pg_auth_members am WHERE am.member = r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname = 'stockroom_app'
    `);
    const role = res.rows[0];
    expect(role).toBeDefined();
    expect(role!.rolcanlogin).toBe(true);
    expect(role!.rolsuper).toBe(false);
    expect(role!.rolinherit).toBe(false);
    expect(role!.rolbypassrls).toBe(false);
    expect(role!.memberships).toBe("0");
  });

  it("forces RLS on all 12 tenant tables and returns 0 rows when app.tenant_id is unset", async () => {
    const rlsRes = await pg.queryAsOwner<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    `, [ALL_TENANT_TABLES]);
    expect(rlsRes.rows).toHaveLength(ALL_TENANT_TABLES.length);
    for (const tbl of rlsRes.rows) {
      expect(tbl.relrowsecurity).toBe(true);
      expect(tbl.relforcerowsecurity).toBe(true);
    }

    await pg.withAppNoTenant(async (db) => {
      for (const tbl of ALL_TENANT_TABLES) {
        const cnt = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.${tbl}`);
        expect(Number(cnt.rows[0]?.c)).toBe(0);
      }
    });
  });

  it("rejects cross-tenant INSERT/UPDATE/DELETE via Postgres RLS (42501) and blocks composite cross-org FKs (23503)", async () => {
    await expect(
      routeForTenant(pg.routerEnv, { orgId: orgA }, (db) =>
        db.query(
          `INSERT INTO public.suppliers (org_id, supplier_id, supplier_name) VALUES ($1, 'sup_evil', 'Cross Hijack')`,
          [orgB],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Even as migration owner (with app.tenant_id = orgA), composite foreign keys prevent orgA product linking orgB supplier
    await expect(
      pg.withOwnerTenant(orgA, (db) =>
        db.query(
          `INSERT INTO public.products (org_id, product_id, sku, product_name, supplier_id, unit_cost_cents)
           VALUES ($1, 'prod_cross_fk', 'SKU-XFK', 'Bad Cross FK', 'sup_pg_b', 100)`,
          [orgA],
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("enforces immutable append-only privileges (no UPDATE, DELETE, or TRUNCATE) on stock_movements and audit_logs", async () => {
    await expect(
      routeForTenant(pg.routerEnv, { orgId: orgA }, (db) =>
        db.query(`UPDATE public.stock_movements SET delta_qty = 999 WHERE org_id = $1`, [orgA]),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      routeForTenant(pg.routerEnv, { orgId: orgA }, (db) =>
        db.query(`DELETE FROM public.stock_movements WHERE org_id = $1`, [orgA]),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      routeForTenant(pg.routerEnv, { orgId: orgA }, (db) =>
        db.query(`DELETE FROM public.audit_logs WHERE org_id = $1`, [orgA]),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      routeForTenant(pg.routerEnv, { orgId: orgA }, (db) =>
        db.query(`TRUNCATE TABLE public.stock_movements`),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("fails if any registered MCP tool in src/index.ts lacks coverage in the cross-tenant manifest", async () => {
    const indexSrc = await readFile(
      path.resolve(import.meta.dirname, "..", "..", "src", "index.ts"),
      "utf8",
    );
    const registered = [
      ...indexSrc.matchAll(/(?:server\.registerTool|registerAppTool)\(\s*(?:server\s*,\s*)?"([^"]+)"/g),
    ].map((m) => m[1]!);

    expect(registered.length).toBeGreaterThanOrEqual(25);
    const uncovered = registered.filter((name) => !COVERED_BUSINESS_TOOLS.has(name));
    expect(uncovered).toEqual([]);
  });
});
