import { neon } from "@neondatabase/serverless";
import * as z from "zod";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue_trend",
  "top_products_by_revenue",
  "top_customers_by_spend",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_summary",
  "price_drift_comparison",
  "repeat_customers",
  "category_monthly_breakdown",
  "average_order_value_by_customer",
] as const;

export const BusinessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
export type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

interface QueryDefinition {
  title: string;
  description: string;
  usesLimit: boolean;
  sql: string;
}

const QUESTION_QUERIES: Record<BusinessQuestion, QueryDefinition> = {
  monthly_revenue_trend: {
    title: "Monthly Revenue Trend",
    description:
      "Monthly non-cancelled order count, units sold, and revenue in dollars across the year.",
    usesLimit: true,
    sql: `
      SELECT
        TO_CHAR(o.order_date, 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        COALESCE(SUM(oi.quantity), 0)::INTEGER AS units_sold,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
      ORDER BY month ASC
      LIMIT $2
    `,
  },
  top_products_by_revenue: {
    title: "Top Products by Revenue",
    description:
      "Best-selling products ranked by historical line-item revenue, joining order_items, orders, products, and categories.",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.sku,
        p.product_name,
        cat.category_name,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd,
        ROUND(p.current_price_cents / 100.0, 2)::FLOAT8 AS current_price_usd
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories cat
        ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE o.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY p.product_id, p.sku, p.product_name, cat.category_name, p.current_price_cents
      ORDER BY revenue_usd DESC, units_sold DESC
      LIMIT $2
    `,
  },
  top_customers_by_spend: {
    title: "Top Customers by Spend",
    description:
      "Customers ranked by non-cancelled spend across normalized customers, orders, and order_items tables.",
    usesLimit: true,
    sql: `
      SELECT
        c.customer_id,
        c.customer_name,
        c.city,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        COALESCE(SUM(oi.quantity), 0)::INTEGER AS total_units,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT8 AS total_spend_usd
      FROM public.customers c
      JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY c.customer_id, c.customer_name, c.city
      ORDER BY total_spend_usd DESC, order_count DESC
      LIMIT $2
    `,
  },
  revenue_by_category: {
    title: "Revenue by Category",
    description:
      "Total revenue, units sold, order count, and distinct products grouped by category.",
    usesLimit: false,
    sql: `
      SELECT
        cat.category_id,
        cat.category_name,
        COUNT(DISTINCT p.product_id)::INTEGER AS product_count,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.categories cat
      JOIN public.products p
        ON p.org_id = cat.org_id AND p.category_id = cat.category_id
      JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE cat.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY cat.category_id, cat.category_name
      ORDER BY revenue_usd DESC
    `,
  },
  revenue_by_city: {
    title: "Revenue by Customer City",
    description:
      "Revenue and order volume aggregated from the canonical customer city in public.customers.",
    usesLimit: false,
    sql: `
      SELECT
        c.city,
        COUNT(DISTINCT c.customer_id)::INTEGER AS customer_count,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.customers c
      JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY c.city
      ORDER BY revenue_usd DESC, c.city ASC
    `,
  },
  order_status_summary: {
    title: "Order Status Summary",
    description:
      "Count and gross value of all orders broken down by lifecycle status.",
    usesLimit: false,
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        COALESCE(SUM(oi.quantity), 0)::INTEGER AS total_units,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT8 AS gross_value_usd
      FROM public.orders o
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY order_count DESC, o.status ASC
    `,
  },
  price_drift_comparison: {
    title: "Historical vs Current Product Price Comparison",
    description:
      "Shows products whose historical order_items.unit_price_cents differs from current_price_cents, demonstrating why unit_price_cents is copied on purpose.",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.product_name,
        ROUND(MIN(oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS min_sold_price_usd,
        ROUND(MAX(oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS max_sold_price_usd,
        ROUND(p.current_price_cents / 100.0, 2)::FLOAT8 AS current_catalog_price_usd,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS historical_revenue_usd,
        ROUND(SUM(oi.quantity * p.current_price_cents) / 100.0, 2)::FLOAT8 AS if_repriced_at_current_usd
      FROM public.products p
      JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE p.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY p.product_id, p.product_name, p.current_price_cents
      ORDER BY (SUM(oi.quantity * p.current_price_cents) - SUM(oi.quantity * oi.unit_price_cents)) DESC, p.product_name ASC
      LIMIT $2
    `,
  },
  repeat_customers: {
    title: "Repeat Customers",
    description:
      "Customers with 2 or more non-cancelled orders, including first/latest order dates and lifetime spend.",
    usesLimit: true,
    sql: `
      SELECT
        c.customer_id,
        c.customer_name,
        c.city,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        MIN(o.order_date)::TEXT AS first_order_date,
        MAX(o.order_date)::TEXT AS latest_order_date,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS lifetime_spend_usd
      FROM public.customers c
      JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY c.customer_id, c.customer_name, c.city
      HAVING COUNT(DISTINCT o.order_id) >= 2
      ORDER BY order_count DESC, lifetime_spend_usd DESC
      LIMIT $2
    `,
  },
  category_monthly_breakdown: {
    title: "Category Monthly Breakdown",
    description:
      "Revenue and units sold for each category by month (YYYY-MM), excluding cancelled orders.",
    usesLimit: true,
    sql: `
      SELECT
        TO_CHAR(o.order_date, 'YYYY-MM') AS month,
        cat.category_name,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories cat
        ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE o.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY TO_CHAR(o.order_date, 'YYYY-MM'), cat.category_name
      ORDER BY month ASC, revenue_usd DESC
      LIMIT $2
    `,
  },
  average_order_value_by_customer: {
    title: "Average Order Value by Customer",
    description:
      "Order count, average order value (AOV), and largest single order per customer (excluding cancelled orders).",
    usesLimit: true,
    sql: `
      WITH order_totals AS (
        SELECT
          o.org_id,
          o.order_id,
          o.customer_id,
          SUM(oi.quantity * oi.unit_price_cents) AS order_cents
        FROM public.orders o
        JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
          AND o.status <> 'cancelled'
        GROUP BY o.org_id, o.order_id, o.customer_id
      )
      SELECT
        c.customer_id,
        c.customer_name,
        c.city,
        COUNT(ot.order_id)::INTEGER AS order_count,
        ROUND(AVG(ot.order_cents) / 100.0, 2)::FLOAT8 AS avg_order_value_usd,
        ROUND(MAX(ot.order_cents) / 100.0, 2)::FLOAT8 AS max_order_value_usd
      FROM public.customers c
      JOIN order_totals ot
        ON ot.org_id = c.org_id AND ot.customer_id = c.customer_id
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.customer_name, c.city
      ORDER BY avg_order_value_usd DESC
      LIMIT $2
    `,
  },
};

export async function describeSalesSchema(databaseUrl: string) {
  const sql = neon(databaseUrl);

  const columns = await sql.query(
    `
    SELECT
      table_schema,
      table_name,
      column_name,
      data_type,
      is_nullable
    FROM information_schema.columns
    WHERE table_schema IN ('public', 'staging')
      AND table_name <> 'schema_migrations'
    ORDER BY
      CASE table_schema WHEN 'public' THEN 0 ELSE 1 END,
      table_name,
      ordinal_position
    `,
  );

  const constraints = await sql.query(
    `
    SELECT
      n.nspname AS table_schema,
      c.relname AS table_name,
      con.conname AS constraint_name,
      CASE con.contype
        WHEN 'p' THEN 'PRIMARY KEY'
        WHEN 'f' THEN 'FOREIGN KEY'
        WHEN 'u' THEN 'UNIQUE'
        WHEN 'c' THEN 'CHECK'
        ELSE con.contype::TEXT
      END AS constraint_type,
      pg_get_constraintdef(con.oid) AS definition
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relname <> 'schema_migrations'
    ORDER BY
      CASE n.nspname WHEN 'public' THEN 0 ELSE 1 END,
      c.relname,
      con.contype,
      con.conname
    `,
  );

  const designNotes = {
    normalizationStages: [
      "staging.flat_sales: Unnormalized spreadsheet import with comma-separated multi-product cells, customer city drift, and mixed historical/current prices.",
      "staging.sales_1nf: 1NF atomic rows (one product line per row) keyed by (org_id, order_id, line_num).",
      "staging.orders_2nf / products_2nf / order_items_2nf: 2NF removes partial dependencies on the composite key.",
      "public.customers, public.categories, public.products, public.orders, public.order_items: Full 3NF removing transitive dependencies.",
    ],
    multiTenantKeyDesign:
      "Every business table stores org_id, every primary key starts with org_id, and every foreign key includes org_id so rows from different companies can never cross-reference each other.",
    deliberateCopyOnPurpose:
      "public.order_items.unit_price_cents intentionally snapshots the sale price at checkout time while public.products.current_price_cents tracks current catalog pricing, preventing catalog updates from rewriting historical invoices.",
  };

  return {
    columns,
    constraints,
    designNotes,
  };
}

export async function runBusinessQuestion(
  databaseUrl: string,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
) {
  const def = QUESTION_QUERIES[question];
  const sql = neon(databaseUrl);
  const params = def.usesLimit ? [orgId, limit] : [orgId];
  const rows = await sql.query(def.sql, params);

  return {
    orgId,
    question,
    title: def.title,
    description: def.description,
    rowCount: rows.length,
    rows,
  };
}

export async function compareSchemaDesigns(databaseUrl: string, orgId: string) {
  const sql = neon(databaseUrl);

  const tableCounts = await sql.query(
    `
    SELECT 'staging.flat_sales' AS table_name, 'unnormalized' AS layer, COUNT(*)::INTEGER AS row_count
    FROM staging.flat_sales WHERE org_id = $1
    UNION ALL
    SELECT 'staging.sales_1nf', '1NF', COUNT(*)::INTEGER FROM staging.sales_1nf WHERE org_id = $1
    UNION ALL
    SELECT 'public.customers', '3NF', COUNT(*)::INTEGER FROM public.customers WHERE org_id = $1
    UNION ALL
    SELECT 'public.categories', '3NF', COUNT(*)::INTEGER FROM public.categories WHERE org_id = $1
    UNION ALL
    SELECT 'public.products', '3NF', COUNT(*)::INTEGER FROM public.products WHERE org_id = $1
    UNION ALL
    SELECT 'public.orders', '3NF', COUNT(*)::INTEGER FROM public.orders WHERE org_id = $1
    UNION ALL
    SELECT 'public.order_items', '3NF', COUNT(*)::INTEGER FROM public.order_items WHERE org_id = $1
    `,
    [orgId],
  );

  const flat1nfViolations = await sql.query(
    `
    SELECT
      row_num,
      order_id,
      product_names,
      quantities,
      unit_prices_cents
    FROM staging.flat_sales
    WHERE org_id = $1
      AND (product_names LIKE '%,%' OR quantities LIKE '%,%')
    ORDER BY row_num ASC
    `,
    [orgId],
  );

  const customerCityAnomalies = await sql.query(
    `
    SELECT
      fs.customer_id,
      MIN(fs.customer_name) AS customer_name,
      ARRAY_AGG(DISTINCT fs.customer_city ORDER BY fs.customer_city) AS flat_cities_found,
      COUNT(DISTINCT fs.customer_city)::INTEGER AS distinct_city_count,
      MAX(c.city) AS canonical_3nf_city
    FROM staging.flat_sales fs
    LEFT JOIN public.customers c
      ON c.org_id = fs.org_id AND c.customer_id = fs.customer_id
    WHERE fs.org_id = $1
    GROUP BY fs.customer_id
    HAVING COUNT(DISTINCT fs.customer_city) > 1
    ORDER BY fs.customer_id ASC
    `,
    [orgId],
  );

  const priceHistoryComparison = await sql.query(
    `
    SELECT
      p.product_id,
      p.product_name,
      ARRAY_AGG(DISTINCT oi.unit_price_cents ORDER BY oi.unit_price_cents) AS historical_prices_cents,
      p.current_price_cents AS canonical_current_price_cents
    FROM public.products p
    JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    WHERE p.org_id = $1
    GROUP BY p.product_id, p.product_name, p.current_price_cents
    HAVING COUNT(DISTINCT oi.unit_price_cents) > 1
       OR MIN(oi.unit_price_cents) <> p.current_price_cents
    ORDER BY p.product_id ASC
    `,
    [orgId],
  );

  return {
    orgId,
    tableCounts,
    anomaliesInFlatDesign: {
      nonAtomicMultiProductRows: flat1nfViolations,
      customerCityContradictions: customerCityAnomalies,
    },
    historicalPricePreservationIn3nf: priceHistoryComparison,
  };
}
