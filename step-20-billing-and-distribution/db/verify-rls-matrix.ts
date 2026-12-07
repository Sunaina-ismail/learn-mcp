import path from "node:path";
import { Client } from "pg";
import { forTenant } from "../src/db.ts";
import { deterministicTestEmbed, toPgVectorLiteral } from "../src/embeddings.ts";
import {
  compareSchemaDesigns,
  createOrder,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
} from "../src/sales.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with environment variables supplied directly.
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
    throw new Error(
      "Both DATABASE_URL (owner) and APP_DATABASE_URL (stockroom_app) must be set to verify RLS.",
    );
  }

  const orgA = `org_matrix_a_${Date.now()}`;
  const orgB = `org_matrix_b_${Date.now()}`;

  const owner = new Client({ connectionString: ownerUrl });
  await owner.connect();

  try {
    // Pre-clean any leftover synthetic rows from an interrupted earlier run, then seed fresh isolated data.
    await owner.query("DELETE FROM public.stripe_session_lookup WHERE org_id IN ($1, $2) OR lookup_key IN ('session:cs_matrix_a1', 'session:cs_matrix_b1')", [orgA, orgB]);
    await owner.query("DELETE FROM public.stripe_webhook_events WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.stripe_checkout_sessions WHERE org_id IN ($1, $2)", [orgA, orgB]);

    // Seed isolated data for Company A and Company B as migration owner.
    await owner.query("BEGIN");
    await owner.query(
      `INSERT INTO public.customers (org_id, customer_id, customer_name, city)
       VALUES ($1, 'cust_a1', 'Alpha Mart', 'Karachi'), ($2, 'cust_b1', 'Beta Foods', 'Lahore')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.categories (org_id, category_id, category_name)
       VALUES ($1, 'cat_a1', 'Grains'), ($2, 'cat_b1', 'Spices')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, product_name, current_price_cents)
       VALUES ($1, 'prod_a1', 'cat_a1', 'SKU-A1', 'Alpha Rice', 1200),
              ($2, 'prod_b1', 'cat_b1', 'SKU-B1', 'Beta Spice', 650)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, 'ord_a1', 'cust_a1', DATE '2026-11-10', 'delivered'),
              ($2, 'ord_b1', 'cust_b1', DATE '2026-11-11', 'delivered')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.order_items (org_id, order_id, line_num, product_id, quantity, unit_price_cents)
       VALUES ($1, 'ord_a1', 1, 'prod_a1', 5, 1200),
              ($2, 'ord_b1', 1, 'prod_b1', 10, 650)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO staging.flat_sales (
         org_id, row_num, order_id, order_date, order_status, customer_id,
         customer_name, customer_city, product_ids, product_names, category_names,
         quantities, unit_prices_cents
       )
       VALUES ($1, 1, 'ord_a1', DATE '2026-11-10', 'delivered', 'cust_a1', 'Alpha Mart', 'Karachi', 'prod_a1', 'Alpha Rice', 'Grains', '5', '1200'),
              ($2, 1, 'ord_b1', DATE '2026-11-11', 'delivered', 'cust_b1', 'Beta Foods', 'Lahore', 'prod_b1', 'Beta Spice', 'Spices', '10', '650')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO staging.sales_1nf (
         org_id, order_id, line_num, order_date, order_status, customer_id,
         customer_name, customer_city, product_id, product_name, category_name,
         quantity, unit_price_cents
       )
       VALUES ($1, 'ord_a1', 1, DATE '2026-11-10', 'delivered', 'cust_a1', 'Alpha Mart', 'Karachi', 'prod_a1', 'Alpha Rice', 'Grains', 5, 1200),
              ($2, 'ord_b1', 1, DATE '2026-11-11', 'delivered', 'cust_b1', 'Beta Foods', 'Lahore', 'prod_b1', 'Beta Spice', 'Spices', 10, 650)`,
      [orgA, orgB],
    );

    const [vecA, vecB] = deterministicTestEmbed([
      "Alpha discount rule 12 percent",
      "Beta discount rule 5 percent",
    ]);
    await owner.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title, source_hash, passage_count)
       VALUES ($1, 'discounts.md', 'Alpha Discounts', 'hash_a', 1),
              ($2, 'discounts.md', 'Beta Discounts', 'hash_b', 1)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, 'discounts.md', 2, 'Alpha discount rule 12 percent', $3::vector(1024)),
              ($2, 'discounts.md', 2, 'Beta discount rule 5 percent', $4::vector(1024))`,
      [orgA, orgB, toPgVectorLiteral(vecA!), toPgVectorLiteral(vecB!)],
    );
    await owner.query(
      `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, version)
       VALUES ($1, 'Alpha target: 500 units/month', 'Alpha Wholesale Net-15', 'Finance lead approval above $1000', 1),
              ($2, 'Beta target: 250 units/month', 'Beta Cash-on-Delivery', 'Store manager sign-off required', 1)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.order_imports (org_id, import_id, user_id, status, total_rows, total_batches)
       VALUES ($1, 'imp_matrix_a1', 'user_matrix_a1', 'queued', 1, 1),
              ($2, 'imp_matrix_b1', 'user_matrix_b1', 'queued', 1, 1)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.order_import_rows (org_id, import_id, row_num, status)
       VALUES ($1, 'imp_matrix_a1', 1, 'pending'),
              ($2, 'imp_matrix_b1', 1, 'pending')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.sales_reports (org_id, report_id, user_id, fiscal_year, status, current_step)
       VALUES ($1, 'rpt_matrix_a1', 'user_matrix_a1', 2026, 'running', 'queued'),
              ($2, 'rpt_matrix_b1', 'user_matrix_b1', 2026, 'running', 'queued')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.event_outbox (org_id, event_id, event_name, payload)
       VALUES ($1, 'evt_matrix_a1', 'order.created', '{"orderId":"ord_a1"}'::jsonb),
              ($2, 'evt_matrix_b1', 'order.created', '{"orderId":"ord_b1"}'::jsonb)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.audit_logs (audit_id, org_id, actor_id, actor_type, role, tool_name, request_id, outcome, reason_code, duration_ms)
       VALUES ($1, $2, 'user_matrix_a1', 'user', 'owner', 'list_orders', 'req_a1', 'allowed', 'ok', 4),
              ($3, $4, 'user_matrix_b1', 'user', 'owner', 'list_orders', 'req_b1', 'allowed', 'ok', 4)`,
      ["aud_matrix_a1", orgA, "aud_matrix_b1", orgB],
    );
    await owner.query(
      `INSERT INTO public.stripe_checkout_sessions (org_id, session_id, target_plan, created_by_user_id, status)
       VALUES ($1, 'cs_matrix_a1', 'pro', 'user_matrix_a1', 'open'),
              ($2, 'cs_matrix_b1', 'pro', 'user_matrix_b1', 'open')`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.stripe_webhook_events (org_id, event_id, event_type, event_created)
       VALUES ($1, 'evt_stripe_matrix_a1', 'checkout.session.completed', 1765000000),
              ($2, 'evt_stripe_matrix_b1', 'checkout.session.completed', 1765000000)`,
      [orgA, orgB],
    );
    await owner.query(
      `INSERT INTO public.stripe_session_lookup (lookup_key, org_id)
       VALUES ('session:cs_matrix_a1', $1), ('session:cs_matrix_b1', $2)`,
      [orgA, orgB],
    );
    await owner.query("COMMIT");

    // 1. Verify least-privilege connector role attributes.
    const roleCheck = await owner.query<{
      rolname: string;
      rolsuper: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolsuper, rolcreaterole, rolbypassrls
       FROM pg_roles WHERE rolname = 'stockroom_app'`,
    );
    assert(roleCheck.rows.length === 1, "stockroom_app role must exist");
    assert(!roleCheck.rows[0]!.rolsuper, "stockroom_app must not be superuser");
    assert(!roleCheck.rows[0]!.rolcreaterole, "stockroom_app must not create roles");
    assert(!roleCheck.rows[0]!.rolbypassrls, "stockroom_app must have NOBYPASSRLS");

    // 2. Matrix check across every table inside forTenant(orgA) using stockroom_app.
    const tables = [
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "public.policy_documents",
      "public.policy_passages",
      "public.company_playbooks",
      "public.order_imports",
      "public.order_import_rows",
      "public.sales_reports",
      "public.event_outbox",
      "public.audit_logs",
      "public.stripe_checkout_sessions",
      "public.stripe_webhook_events",
      "public.stripe_session_lookup",
      "staging.flat_sales",
      "staging.sales_1nf",
    ];
    await forTenant(appUrl, orgA, async (db) => {
      for (const tbl of tables) {
        // Planted Bug #1: SELECT WITHOUT a WHERE clause -> RLS USING must still return ONLY orgA.
        const res = await db.query<{ org_id: string }>(`SELECT org_id FROM ${tbl}`);
        assert(res.rows.length > 0, `Expected rows in ${tbl} for ${orgA}`);
        assert(
          res.rows.every((r) => r.org_id === orgA),
          `Planted Bug #1 caught failure: cross-tenant row leaked from ${tbl}`,
        );
      }

      // Tool matrix for orgA: list_orders, get_sales_summary, answer_business_question, compare_designs
      const listed = await listOrders(db, orgA, { limit: 10 });
      assert(listed.ok && listed.orders.every((o) => o.customer_id === "cust_a1"), "listOrders scoped to orgA");

      const summary = await getSalesSummary(db, orgA, { groupBy: "customer", limit: 10 });
      assert(
        summary.breakdown.every((b) => b.customer_id === "cust_a1"),
        "getSalesSummary scoped to orgA",
      );

      const qRes = await runBusinessQuestion(db, orgA, "top_customers_by_spend", 10);
      assert(qRes.rows.every((r) => r.customer_id === "cust_a1"), "runBusinessQuestion scoped to orgA");

      const cmp = await compareSchemaDesigns(db, orgA);
      assert(cmp.orgId === orgA, "compareSchemaDesigns scoped to orgA");

      // Identical not-found error when Company A references Company B's customer or product.
      const missingCust = await createOrder(db, orgA, {
        customerId: "cust_b1",
        status: "pending",
        items: [{ productId: "prod_a1", quantity: 1 }],
      });
      const missingFake = await createOrder(db, orgA, {
        customerId: "cust_does_not_exist",
        status: "pending",
        items: [{ productId: "prod_a1", quantity: 1 }],
      });
      assert(!missingCust.ok && !missingFake.ok && missingCust.error === missingFake.error, "Not-found error must be identical across missing vs other-tenant customer");

      // Transactional createOrder succeeds for Company A's own customer + product.
      const created = await createOrder(db, orgA, {
        customerId: "cust_a1",
        status: "paid",
        items: [{ productId: "prod_a1", quantity: 3 }],
      });
      assert(created.ok && created.order.totalUsd === 36, "createOrder snapshots current_price_cents into unit_price_cents");
    });

    // Cross-tenant write attempt (Planted Bug #2 simulation) in its own transaction:
    // WITH CHECK must reject inserting orgB row while scoped to orgA (SQLSTATE 42501).
    let writeBlocked = false;
    try {
      await forTenant(appUrl, orgA, async (db) => {
        await db.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ord_forged', 'cust_b1', DATE '2026-11-12', 'pending')`,
          [orgB],
        );
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "42501") {
        writeBlocked = true;
      }
    }
    assert(writeBlocked, "RLS WITH CHECK must block writing orgB row while scoped to orgA");

    // 3. Planted Bug #3: Query outside forTenant (no set_config) must fail closed (0 rows).
    const unauthClient = new Client({ connectionString: appUrl });
    await unauthClient.connect();
    try {
      for (const tbl of tables) {
        const res = await unauthClient.query<{ cnt: string }>(
          `SELECT COUNT(*)::TEXT AS cnt FROM ${tbl}`,
        );
        assert(
          res.rows[0]?.cnt === "0",
          `Planted Bug #3 failed: ${tbl} returned ${res.rows[0]?.cnt} rows without app.tenant_id`,
        );
      }

      // Privilege gaps from lesson 19.10: TRUNCATE, schema_migrations, and DDL must all be denied (42501).
      for (const forbiddenSql of [
        "TRUNCATE public.orders",
        "TRUNCATE public.policy_passages",
        "TRUNCATE public.company_playbooks",
        "TRUNCATE public.order_imports",
        "TRUNCATE public.order_import_rows",
        "TRUNCATE public.sales_reports",
        "TRUNCATE public.event_outbox",
        "TRUNCATE public.audit_logs",
        "UPDATE public.audit_logs SET reason_code = 'tampered'",
        "DELETE FROM public.audit_logs",
        "SELECT COUNT(*) FROM public.schema_migrations",
        "CREATE TABLE public.rogue_table (id INT)",
      ]) {
        let denied = false;
        try {
          await unauthClient.query(forbiddenSql);
        } catch (err) {
          if ((err as { code?: string }).code === "42501") {
            denied = true;
          }
        }
        assert(denied, `Expected permission denied (42501) for: ${forbiddenSql}`);
      }
    } finally {
      await unauthClient.end();
    }

    console.log("PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.");
  } catch (origErr) {
    console.error("RLS matrix error before cleanup:", origErr);
    throw origErr;
  } finally {
    await owner.query("ROLLBACK").catch(() => {});
    // Always clean up synthetic matrix companies.
    await owner.query("DELETE FROM public.stripe_session_lookup WHERE org_id IN ($1, $2) OR lookup_key IN ('session:cs_matrix_a1', 'session:cs_matrix_b1')", [orgA, orgB]);
    await owner.query("DELETE FROM public.stripe_webhook_events WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.stripe_checkout_sessions WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.audit_logs WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.event_outbox WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.sales_reports WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.order_import_rows WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.order_imports WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.company_playbooks WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.policy_passages WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.policy_documents WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.order_items WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.orders WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.products WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.categories WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM public.customers WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM staging.sales_1nf WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.query("DELETE FROM staging.flat_sales WHERE org_id IN ($1, $2)", [orgA, orgB]);
    await owner.end();
  }
}

runRlsMatrix().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
