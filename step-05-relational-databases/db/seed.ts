import path from "node:path";
import { Pool } from "@neondatabase/serverless";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with DATABASE_URL supplied directly via environment variables.
  }
}

async function seedOrganization(): Promise<void> {
  loadLocalEnv();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is missing. Add it to step-05-relational-databases/.dev.vars or pass it via the environment.",
    );
  }

  const targetOrgId = (process.argv[2] ?? process.env.SEED_ORG_ID ?? "").trim();
  if (!targetOrgId) {
    throw new Error(
      "Provide a target organization ID: npm run db:seed -- <org_id>",
    );
  }
  if (targetOrgId === "org_demo") {
    console.log("org_demo is already seeded by migrations.");
    return;
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `
      INSERT INTO staging.flat_sales (
        org_id, row_num, order_id, order_date, order_status,
        customer_id, customer_name, customer_city,
        product_ids, product_names, category_names, quantities, unit_prices_cents
      )
      SELECT
        $1, row_num, order_id, order_date, order_status,
        customer_id, customer_name, customer_city,
        product_ids, product_names, category_names, quantities, unit_prices_cents
      FROM staging.flat_sales
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, row_num) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO staging.sales_1nf (
        org_id, order_id, line_num, order_date, order_status,
        customer_id, customer_name, customer_city,
        product_id, product_name, category_name, quantity, unit_price_cents
      )
      SELECT
        $1, order_id, line_num, order_date, order_status,
        customer_id, customer_name, customer_city,
        product_id, product_name, category_name, quantity, unit_price_cents
      FROM staging.sales_1nf
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, order_id, line_num) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO public.customers (org_id, customer_id, customer_name, city)
      SELECT $1, customer_id, customer_name, city
      FROM public.customers
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, customer_id) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO public.categories (org_id, category_id, category_name)
      SELECT $1, category_id, category_name
      FROM public.categories
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, category_id) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO public.products (
        org_id, product_id, category_id, sku, product_name, current_price_cents, is_active
      )
      SELECT $1, product_id, category_id, sku, product_name, current_price_cents, is_active
      FROM public.products
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, product_id) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
      SELECT $1, order_id, customer_id, order_date, status
      FROM public.orders
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, order_id) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query(
      `
      INSERT INTO public.order_items (
        org_id, order_id, line_num, product_id, quantity, unit_price_cents
      )
      SELECT $1, order_id, line_num, product_id, quantity, unit_price_cents
      FROM public.order_items
      WHERE org_id = 'org_demo'
      ON CONFLICT (org_id, order_id, line_num) DO NOTHING
      `,
      [targetOrgId],
    );

    await client.query("COMMIT");

    const counts = await client.query<{ table_name: string; row_count: string }>(
      `
      SELECT 'staging.flat_sales' AS table_name, COUNT(*)::TEXT AS row_count
      FROM staging.flat_sales WHERE org_id = $1
      UNION ALL
      SELECT 'public.customers', COUNT(*)::TEXT FROM public.customers WHERE org_id = $1
      UNION ALL
      SELECT 'public.categories', COUNT(*)::TEXT FROM public.categories WHERE org_id = $1
      UNION ALL
      SELECT 'public.products', COUNT(*)::TEXT FROM public.products WHERE org_id = $1
      UNION ALL
      SELECT 'public.orders', COUNT(*)::TEXT FROM public.orders WHERE org_id = $1
      UNION ALL
      SELECT 'public.order_items', COUNT(*)::TEXT FROM public.order_items WHERE org_id = $1
      `,
      [targetOrgId],
    );

    console.log(`Seeded organization ${targetOrgId}:`);
    for (const row of counts.rows) {
      console.log(`  ${row.table_name}: ${row.row_count} rows`);
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedOrganization().catch((error) => {
  console.error("Seed failed:", error);
  process.exitCode = 1;
});
