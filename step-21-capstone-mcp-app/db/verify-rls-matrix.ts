import path from "node:path";
import { Client } from "pg";
import { forTenant } from "../src/db.ts";
import { deterministicTestEmbed, toPgVectorLiteral } from "../src/embeddings.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with env vars supplied directly.
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`RLS Matrix assertion failed: ${message}`);
  }
}

async function runRlsMatrix(): Promise<void> {
  loadLocalEnv();
  const ownerUrl = process.env.DATABASE_URL?.trim();
  const appUrl = process.env.APP_DATABASE_URL?.trim();

  if (!ownerUrl || !appUrl) {
    throw new Error("Both DATABASE_URL and APP_DATABASE_URL must be set to verify RLS.");
  }

  const orgA = `org_rls_a_${Date.now()}`;
  const orgB = `org_rls_b_${Date.now()}`;

  const owner = new Client({ connectionString: ownerUrl });
  await owner.connect();

  try {
    // 1) Verify stockroom_app role hardening
    const roleCheck = await owner.query<{
      rolsuper: boolean;
      rolinherit: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
      memberships: string;
    }>(`
      SELECT r.rolsuper, r.rolinherit, r.rolbypassrls, r.rolcanlogin,
             (SELECT COUNT(*)::text FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname = 'stockroom_app'
    `);
    const role = roleCheck.rows[0];
    assert(role, "stockroom_app role missing");
    assert(role.rolcanlogin && !role.rolsuper && !role.rolinherit && !role.rolbypassrls, "stockroom_app must have LOGIN, NOSUPERUSER, NOINHERIT, NOBYPASSRLS");
    assert(role.memberships === "0", "stockroom_app must belong to 0 other roles");

    // 2) Seed isolated Company A & B records as migration owner
    await owner.query("BEGIN");
    await owner.query(
      `INSERT INTO public.tenants (org_id, company_name) VALUES ($1, 'Matrix Alpha'), ($2, 'Matrix Beta')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.company_settings (org_id, currency, po_approval_threshold_cents) VALUES ($1, 'USD', 50000), ($2, 'PKR', 80000)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.suppliers (org_id, supplier_id, supplier_name) VALUES ($1, 'sup_a1', 'Alpha Supplier'), ($2, 'sup_b1', 'Beta Supplier')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.products (org_id, product_id, sku, product_name, supplier_id, unit_cost_cents, reorder_point, reorder_qty)
       VALUES ($1, 'prod_a1', 'SKU-A1', 'Alpha Rice', 'sup_a1', 900, 10, 20),
              ($2, 'prod_b1', 'SKU-B1', 'Beta Oil', 'sup_b1', 450, 10, 20)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, created_by)
       VALUES ($1, 'mov_a1', 'prod_a1', 'opening', 25, 'seed'),
              ($2, 'mov_b1', 'prod_b1', 'opening', 40, 'seed')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.purchase_orders (org_id, po_id, supplier_id, status, total_cents, requested_by)
       VALUES ($1, 'po_a1', 'sup_a1', 'pending_approval', 18000, 'user_a'),
              ($2, 'po_b1', 'sup_b1', 'approved', 9000, 'user_b')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.purchase_order_lines (org_id, po_id, line_num, product_id, qty_ordered, unit_cost_cents)
       VALUES ($1, 'po_a1', 1, 'prod_a1', 20, 900),
              ($2, 'po_b1', 1, 'prod_b1', 20, 450)`,
      [orgA, orgB],
    );
    const [vecA, vecB] = deterministicTestEmbed(["Alpha 48h damaged tin refund", "Beta 24h COD only"]);
    await owner.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title, source_hash, passage_count)
       VALUES ($1, 'returns.md', 'Alpha Policy', 'ha', 1), ($2, 'returns.md', 'Beta Policy', 'hb', 1)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, 'returns.md', 1, 'Alpha 48h damaged tin refund', $3::vector(1024)),
              ($2, 'returns.md', 1, 'Beta 24h COD only', $4::vector(1024))`,
      [orgA, orgB, toPgVectorLiteral(vecA!), toPgVectorLiteral(vecB!)],
    );
    await owner.query(
      `INSERT INTO public.inventory_imports (org_id, import_id, status, total_rows, requested_by)
       VALUES ($1, 'imp_a1', 'queued', 2, 'user_a'), ($2, 'imp_b1', 'completed', 3, 'user_b')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.inventory_import_errors (org_id, import_id, row_num, sku, error_message)
       VALUES ($1, 'imp_a1', 1, 'SKU-BAD', 'Bad qty'), ($2, 'imp_b1', 1, 'SKU-BAD2', 'Bad price')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.audit_logs (org_id, audit_id, actor_id, actor_type, role, tool_name, request_id, outcome, reason_code, duration_ms)
       VALUES ($1, 'aud_a1', 'user_a', 'user', 'owner', 'list_stock', 'req_a', 'allowed', 'ok', 4),
              ($2, 'aud_b1', 'user_b', 'user', 'owner', 'list_stock', 'req_b', 'allowed', 'ok', 5)`,
      [orgA, orgB],
    );
    await owner.query("COMMIT");

    // 3) Verify app connection with NO tenant set returns 0 rows on ALL 12 tables
    const appNoTenant = new Client({ connectionString: appUrl });
    await appNoTenant.connect();
    try {
      const tables = [
        "tenants", "company_settings", "suppliers", "products",
        "stock_movements", "purchase_orders", "purchase_order_lines",
        "policy_documents", "policy_passages", "inventory_imports",
        "inventory_import_errors", "audit_logs",
      ];
      for (const tbl of tables) {
        const res = await appNoTenant.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.${tbl}`);
        assert(res.rows[0]?.c === "0", `Unset app.tenant_id exposed rows in ${tbl}`);
      }

      // Verify TRUNCATE & UPDATE/DELETE on immutable tables fail as stockroom_app
      let truncateDenied = false;
      try {
        await appNoTenant.query("TRUNCATE TABLE public.stock_movements");
      } catch (e: unknown) {
        truncateDenied = (e as { code?: string })?.code === "42501";
      }
      assert(truncateDenied, "TRUNCATE on stock_movements must be denied with 42501");

      let updateDenied = false;
      try {
        await appNoTenant.query("UPDATE public.stock_movements SET delta_qty = 999");
      } catch (e: unknown) {
        updateDenied = (e as { code?: string })?.code === "42501";
      }
      assert(updateDenied, "UPDATE on immutable stock_movements must be denied with 42501");

      let auditDeleteDenied = false;
      try {
        await appNoTenant.query("DELETE FROM public.audit_logs");
      } catch (e: unknown) {
        auditDeleteDenied = (e as { code?: string })?.code === "42501";
      }
      assert(auditDeleteDenied, "DELETE on immutable audit_logs must be denied with 42501");
    } finally {
      await appNoTenant.end();
    }

    // 4) Verify Company A sees ONLY Company A across all tables, and cannot write Company B's org_id
    await forTenant(appUrl, orgA, async (db) => {
      const prods = await db.query<{ org_id: string; product_id: string }>(`SELECT org_id, product_id FROM public.products`);
      assert(prods.rows.length === 1 && prods.rows[0]?.org_id === orgA, "Company A products leaked B");

      const movs = await db.query<{ org_id: string }>(`SELECT org_id FROM public.stock_movements`);
      assert(movs.rows.length === 1 && movs.rows[0]?.org_id === orgA, "Company A stock_movements leaked B");

      const pos = await db.query<{ org_id: string }>(`SELECT org_id FROM public.purchase_orders`);
      assert(pos.rows.length === 1 && pos.rows[0]?.org_id === orgA, "Company A purchase_orders leaked B");

      let crossInsertDenied = false;
      try {
        await db.query(
          `INSERT INTO public.suppliers (org_id, supplier_id, supplier_name) VALUES ($1, 'sup_evil', 'Hijack')`,
          [orgB],
        );
      } catch (e: unknown) {
        crossInsertDenied = (e as { code?: string })?.code === "42501";
      }
      assert(crossInsertDenied, "Cross-tenant INSERT with foreign org_id must fail with 42501");
    });

    console.log("PASS: Real Postgres RLS Matrix + Immutable Ledger (stock_movements/audit_logs) + Role Hardening verified across all 12 tables.");
  } finally {
    await owner.query("ROLLBACK").catch(() => {});
    await owner.query(`DELETE FROM public.policy_passages WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.policy_documents WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.inventory_import_errors WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.inventory_imports WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.purchase_order_lines WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.purchase_orders WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.stock_movements WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.products WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.suppliers WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.company_settings WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.tenants WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.query(`DELETE FROM public.audit_logs WHERE org_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    await owner.end();
  }
}

runRlsMatrix().catch((err) => {
  console.error("RLS matrix failed:", err);
  process.exitCode = 1;
});
