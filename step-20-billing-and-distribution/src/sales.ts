import * as z from "zod";
import type { SqlExecutor } from "./db";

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

export const SummaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SummaryGroupBy = z.infer<typeof SummaryGroupBySchema>;

export const OrderStatusSchema = z.enum([
  "pending",
  "paid",
  "shipped",
  "delivered",
  "cancelled",
]);

export const IsoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.");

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

const CursorPayloadSchema = z.object({
  d: IsoDateSchema,
  id: z.string().trim().min(1).max(80),
});

function encodeCursor(orderDate: string, orderId: string): string {
  return Buffer.from(JSON.stringify({ d: orderDate, id: orderId }), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(raw: string): { d: string; id: string } | null {
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = CursorPayloadSchema.safeParse(JSON.parse(decoded));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function describeSalesSchema(db: SqlExecutor) {
  const columnsResult = await db.query(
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

  const constraintsResult = await db.query(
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

  const rlsResult = await db.query(
    `
    SELECT
      n.nspname AS table_schema,
      c.relname AS table_name,
      c.relrowsecurity AS rls_enabled,
      c.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relkind = 'r'
      AND c.relname <> 'schema_migrations'
    ORDER BY table_schema, table_name
    `,
  );

  return {
    columns: columnsResult.rows,
    constraints: constraintsResult.rows,
    rlsStatus: rlsResult.rows,
    designNotes: {
      normalizationStages: [
        "staging.flat_sales: Unnormalized spreadsheet import with comma-separated multi-product cells and customer city drift.",
        "staging.sales_1nf -> staging.orders_2nf/products_2nf/order_items_2nf -> public 3NF tables.",
      ],
      multiTenantKeyDesign:
        "Every table stores org_id, every primary key starts with org_id, every foreign key includes org_id, and Postgres FORCE ROW LEVEL SECURITY filters every transaction via set_config('app.tenant_id', $1, true).",
      deliberateCopyOnPurpose:
        "public.order_items.unit_price_cents intentionally freezes historical checkout price while public.products.current_price_cents tracks current catalog pricing.",
    },
  };
}

export async function runBusinessQuestion(
  db: SqlExecutor,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
) {
  const def = QUESTION_QUERIES[question];
  const params = def.usesLimit ? [orgId, limit] : [orgId];
  const result = await db.query(def.sql, params);

  return {
    orgId,
    question,
    title: def.title,
    description: def.description,
    rowCount: result.rows.length,
    rows: result.rows,
  };
}

export async function compareSchemaDesigns(db: SqlExecutor, orgId: string) {
  const tableCounts = await db.query(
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

  const flat1nfViolations = await db.query(
    `
    SELECT row_num, order_id, product_names, quantities, unit_prices_cents
    FROM staging.flat_sales
    WHERE org_id = $1
      AND (product_names LIKE '%,%' OR quantities LIKE '%,%')
    ORDER BY row_num ASC
    `,
    [orgId],
  );

  const customerCityAnomalies = await db.query(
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

  const priceHistoryComparison = await db.query(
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
    tableCounts: tableCounts.rows,
    anomaliesInFlatDesign: {
      nonAtomicMultiProductRows: flat1nfViolations.rows,
      customerCityContradictions: customerCityAnomalies.rows,
    },
    historicalPricePreservationIn3nf: priceHistoryComparison.rows,
  };
}

export async function listOrders(
  db: SqlExecutor,
  orgId: string,
  filters: {
    status?: z.infer<typeof OrderStatusSchema>;
    customerId?: string;
    productId?: string;
    dateFrom?: string;
    dateTo?: string;
    cursor?: string;
    limit: number;
  },
) {
  let cursorDate: string | null = null;
  let cursorOrderId: string | null = null;
  if (filters.cursor) {
    const parsed = decodeCursor(filters.cursor);
    if (!parsed) {
      return {
        ok: false as const,
        error: "Invalid pagination cursor. Pass the exact nextCursor returned by list_orders.",
      };
    }
    cursorDate = parsed.d;
    cursorOrderId = parsed.id;
  }

  const conditions: string[] = ["o.org_id = $1"];
  const params: unknown[] = [orgId];
  let idx = 2;

  if (filters.status) {
    conditions.push(`o.status = $${idx++}`);
    params.push(filters.status);
  }
  if (filters.customerId) {
    conditions.push(`o.customer_id = $${idx++}`);
    params.push(filters.customerId);
  }
  if (filters.productId) {
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items fi WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fi.product_id = $${idx++})`,
    );
    params.push(filters.productId);
  }
  if (filters.dateFrom) {
    conditions.push(`o.order_date >= $${idx++}::date`);
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    conditions.push(`o.order_date <= $${idx++}::date`);
    params.push(filters.dateTo);
  }
  if (cursorDate && cursorOrderId) {
    conditions.push(`(o.order_date, o.order_id) < ($${idx++}::date, $${idx++})`);
    params.push(cursorDate, cursorOrderId);
  }

  params.push(filters.limit + 1);
  const limitPlaceholder = `$${idx}`;

  const result = await db.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    city: string;
    line_items: number;
    total_units: number;
    total_usd: number;
  }>(
    `
    SELECT
      o.order_id,
      TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
      o.status,
      c.customer_id,
      c.customer_name,
      c.city,
      COUNT(oi.line_num)::INTEGER AS line_items,
      COALESCE(SUM(oi.quantity), 0)::INTEGER AS total_units,
      ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT8 AS total_usd
    FROM public.orders o
    JOIN public.customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    LEFT JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.customer_name, c.city
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT ${limitPlaceholder}
    `,
    params,
  );

  const hasMore = result.rows.length > filters.limit;
  const orders = hasMore ? result.rows.slice(0, filters.limit) : result.rows;
  const last = orders[orders.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(last.order_date, last.order_id) : null;

  return {
    ok: true as const,
    orgId,
    count: orders.length,
    hasMore,
    nextCursor,
    orders,
  };
}

export async function getSalesSummary(
  db: SqlExecutor,
  orgId: string,
  params: {
    groupBy: SummaryGroupBy;
    dateFrom?: string;
    dateTo?: string;
    limit: number;
  },
) {
  const conditions: string[] = ["o.org_id = $1", "o.status <> 'cancelled'"];
  const values: unknown[] = [orgId];
  let idx = 2;

  if (params.dateFrom) {
    conditions.push(`o.order_date >= $${idx++}::date`);
    values.push(params.dateFrom);
  }
  if (params.dateTo) {
    conditions.push(`o.order_date <= $${idx++}::date`);
    values.push(params.dateTo);
  }

  const whereClause = conditions.join(" AND ");

  const totalsRes = await db.query<{
    order_count: number;
    total_units: number;
    total_revenue_usd: number;
  }>(
    `
    SELECT
      COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
      COALESCE(SUM(oi.quantity), 0)::INTEGER AS total_units,
      ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT8 AS total_revenue_usd
    FROM public.orders o
    JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE ${whereClause}
    `,
    values,
  );

  const limitParam = `$${idx}`;
  const groupValues = [...values, params.limit];

  const groupSqlMap: Record<SummaryGroupBy, string> = {
    month: `
      SELECT
        TO_CHAR(o.order_date, 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
      ORDER BY month ASC
      LIMIT ${limitParam}
    `,
    product: `
      SELECT
        p.product_id,
        p.product_name,
        cat.category_name,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories cat
        ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE ${whereClause}
      GROUP BY p.product_id, p.product_name, cat.category_name
      ORDER BY revenue_usd DESC, units_sold DESC
      LIMIT ${limitParam}
    `,
    customer: `
      SELECT
        c.customer_id,
        c.customer_name,
        c.city,
        COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
        SUM(oi.quantity)::INTEGER AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT8 AS revenue_usd
      FROM public.orders o
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY c.customer_id, c.customer_name, c.city
      ORDER BY revenue_usd DESC, order_count DESC
      LIMIT ${limitParam}
    `,
  };

  const breakdownRes = await db.query(groupSqlMap[params.groupBy], groupValues);

  return {
    orgId,
    groupBy: params.groupBy,
    totals: totalsRes.rows[0] ?? {
      order_count: 0,
      total_units: 0,
      total_revenue_usd: 0,
    },
    breakdown: breakdownRes.rows,
  };
}

export async function createOrder(
  db: SqlExecutor,
  orgId: string,
  input: {
    customerId: string;
    orderDate?: string;
    status: "pending" | "paid";
    items: Array<{ productId: string; quantity: number }>;
  },
) {
  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      return {
        ok: false as const,
        error: `Duplicate productId "${item.productId}" in order items. Combine quantities into a single line.`,
      };
    }
    seenProducts.add(item.productId);
  }

  const orderDate =
    input.orderDate ?? new Date().toISOString().slice(0, 10);
  const parsedDate = new Date(`${orderDate}T00:00:00Z`);
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== orderDate
  ) {
    return {
      ok: false as const,
      error: `Invalid calendar date "${orderDate}". Use a real YYYY-MM-DD date.`,
    };
  }

  // Identical "not found" error whether missing or owned by another tenant (lesson 19.10).
  const customerRes = await db.query<{
    customer_id: string;
    customer_name: string;
    city: string;
  }>(
    `
    SELECT customer_id, customer_name, city
    FROM public.customers
    WHERE org_id = $1 AND customer_id = $2
    LIMIT 1
    `,
    [orgId, input.customerId],
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    return {
      ok: false as const,
      error: "Customer not found.",
    };
  }

  const productIds = input.items.map((item) => item.productId);
  const productRes = await db.query<{
    product_id: string;
    product_name: string;
    current_price_cents: number;
  }>(
    `
    SELECT product_id, product_name, current_price_cents
    FROM public.products
    WHERE org_id = $1
      AND product_id = ANY($2::text[])
      AND is_active = TRUE
    `,
    [orgId, productIds],
  );

  const productsById = new Map(
    productRes.rows.map((p) => [p.product_id, p]),
  );

  for (const item of input.items) {
    if (!productsById.has(item.productId)) {
      return {
        ok: false as const,
        error: "Product not found or inactive.",
      };
    }
  }

  const orderId = `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

  await db.query(
    `
    INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
    VALUES ($1, $2, $3, $4::date, $5)
    `,
    [orgId, orderId, customer.customer_id, orderDate, input.status],
  );

  const insertedItems: Array<{
    lineNum: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceUsd: number;
    lineTotalUsd: number;
  }> = [];

  let totalCents = 0;
  for (let i = 0; i < input.items.length; i++) {
    const lineNum = i + 1;
    const item = input.items[i]!;
    const product = productsById.get(item.productId)!;
    const unitPriceCents = Number(product.current_price_cents);
    const lineCents = unitPriceCents * item.quantity;
    totalCents += lineCents;

    await db.query(
      `
      INSERT INTO public.order_items (
        org_id, order_id, line_num, product_id, quantity, unit_price_cents
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      `,
      [orgId, orderId, lineNum, item.productId, item.quantity, unitPriceCents],
    );

    insertedItems.push({
      lineNum,
      productId: product.product_id,
      productName: product.product_name,
      quantity: item.quantity,
      unitPriceUsd: Number((unitPriceCents / 100).toFixed(2)),
      lineTotalUsd: Number((lineCents / 100).toFixed(2)),
    });
  }

  const totalUsd = Number((totalCents / 100).toFixed(2));
  const emittedEvents: Array<{
    eventId: string;
    eventName: "order.created" | "sales.threshold_reached";
    payload: Record<string, unknown>;
  }> = [];

  // Transactional outbox: order.created is written in the exact same Postgres transaction as the order.
  const orderEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const orderEventPayload = {
    orderId,
    customerName: customer.customer_name,
    orderDate,
    status: input.status,
    itemCount: insertedItems.length,
    totalUsd,
  };
  await db.query(
    `
    INSERT INTO public.event_outbox (org_id, event_id, event_name, payload)
    VALUES ($1, $2, 'order.created', $3::jsonb)
    `,
    [orgId, orderEventId, JSON.stringify(orderEventPayload)],
  );
  emittedEvents.push({
    eventId: orderEventId,
    eventName: "order.created",
    payload: orderEventPayload,
  });

  // Check configurable company monthly threshold inside the same transaction so rolled-back orders never trigger alerts.
  const month = orderDate.slice(0, 7);
  const monthStart = `${month}-01`;
  const [settingsRes, monthTotalRes] = await Promise.all([
    db.query<{ sales_threshold_cents: number | string; currency: string }>(
      `
      SELECT sales_threshold_cents, currency
      FROM public.company_settings
      WHERE org_id = $1
      LIMIT 1
      `,
      [orgId],
    ),
    db.query<{ total_cents: string }>(
      `
      SELECT COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS total_cents
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.status <> 'cancelled'
        AND o.order_date >= $2::date
        AND o.order_date < ($2::date + INTERVAL '1 month')
      `,
      [orgId, monthStart],
    ),
  ]);

  const thresholdCents = Number(settingsRes.rows[0]?.sales_threshold_cents ?? 100_000);
  const thresholdUsd = Number((thresholdCents / 100).toFixed(2));
  const currency = settingsRes.rows[0]?.currency ?? "USD";
  const monthlyTotalUsd = Number(
    (Number(monthTotalRes.rows[0]?.total_cents ?? totalCents) / 100).toFixed(2),
  );

  if (thresholdUsd > 0 && monthlyTotalUsd >= thresholdUsd) {
    const existingThreshold = await db.query<{ exists_flag: number }>(
      `
      SELECT 1 AS exists_flag
      FROM public.event_outbox
      WHERE org_id = $1
        AND event_name = 'sales.threshold_reached'
        AND payload->>'month' = $2
        AND COALESCE((payload->>'thresholdUsd')::numeric, 0) = $3
      LIMIT 1
      `,
      [orgId, month, thresholdUsd],
    );

    if (existingThreshold.rows.length === 0) {
      const thresholdEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const thresholdPayload = {
        month,
        monthlyTotalUsd,
        thresholdUsd,
        currency,
        triggeringOrderId: orderId,
      };
      await db.query(
        `
        INSERT INTO public.event_outbox (org_id, event_id, event_name, payload)
        VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb)
        `,
        [orgId, thresholdEventId, JSON.stringify(thresholdPayload)],
      );
      emittedEvents.push({
        eventId: thresholdEventId,
        eventName: "sales.threshold_reached",
        payload: thresholdPayload,
      });
    }
  }

  return {
    ok: true as const,
    order: {
      orderId,
      orderDate,
      status: input.status,
      customerId: customer.customer_id,
      customerName: customer.customer_name,
      city: customer.city,
      itemCount: insertedItems.length,
      totalUsd,
      items: insertedItems,
    },
    emittedEvents,
  };
}

export async function getOrderById(
  db: SqlExecutor,
  orgId: string,
  orderId: string,
) {
  const headerRes = await db.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    city: string;
  }>(
    `
    SELECT
      o.order_id,
      TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
      o.status,
      c.customer_id,
      c.customer_name,
      c.city
    FROM public.orders o
    JOIN public.customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1 AND o.order_id = $2
    LIMIT 1
    `,
    [orgId, orderId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    // Identical error whether orderId does not exist or belongs to another company (lesson 19.10).
    return {
      ok: false as const,
      error: "Order not found.",
    };
  }

  const itemsRes = await db.query<{
    line_num: number;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price_cents: number;
  }>(
    `
    SELECT
      oi.line_num,
      p.product_id,
      p.product_name,
      oi.quantity,
      oi.unit_price_cents
    FROM public.order_items oi
    JOIN public.products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1 AND oi.order_id = $2
    ORDER BY oi.line_num ASC
    `,
    [orgId, orderId],
  );

  const items = itemsRes.rows.map((item) => {
    const unitPriceUsd = Number((Number(item.unit_price_cents) / 100).toFixed(2));
    const lineTotalUsd = Number(
      ((Number(item.unit_price_cents) * Number(item.quantity)) / 100).toFixed(2),
    );
    return {
      lineNum: Number(item.line_num),
      productId: item.product_id,
      productName: item.product_name,
      quantity: Number(item.quantity),
      unitPriceUsd,
      lineTotalUsd,
    };
  });

  const totalUsd = Number(
    items.reduce((sum, item) => sum + item.lineTotalUsd, 0).toFixed(2),
  );

  return {
    ok: true as const,
    order: {
      orderId: header.order_id,
      orderDate: header.order_date,
      status: header.status,
      customerId: header.customer_id,
      customerName: header.customer_name,
      city: header.city,
      itemCount: items.length,
      totalUsd,
      items,
    },
  };
}

export async function getOrderFormCatalog(db: SqlExecutor, orgId: string) {
  const [customersRes, productsRes] = await Promise.all([
    db.query<{
      customer_id: string;
      customer_name: string;
      city: string;
    }>(
      `
      SELECT customer_id, customer_name, city
      FROM public.customers
      WHERE org_id = $1
      ORDER BY customer_name ASC
      LIMIT 100
      `,
      [orgId],
    ),
    db.query<{
      product_id: string;
      sku: string;
      product_name: string;
      category_name: string;
      current_price_cents: number;
    }>(
      `
      SELECT
        p.product_id,
        p.sku,
        p.product_name,
        c.category_name,
        p.current_price_cents
      FROM public.products p
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
        AND p.is_active = TRUE
      ORDER BY p.product_name ASC
      LIMIT 100
      `,
      [orgId],
    ),
  ]);

  return {
    customers: customersRes.rows.map((c) => ({
      customerId: String(c.customer_id),
      customerName: String(c.customer_name),
      city: String(c.city),
    })),
    products: productsRes.rows.map((p) => ({
      productId: String(p.product_id),
      sku: String(p.sku),
      productName: String(p.product_name),
      categoryName: String(p.category_name),
      priceUsd: Number((Number(p.current_price_cents) / 100).toFixed(2)),
    })),
  };
}

export async function cancelOrder(
  db: SqlExecutor,
  orgId: string,
  orderId: string,
) {
  const existingRes = await db.query<{
    order_id: string;
    status: string;
    customer_id: string;
    order_date: string;
  }>(
    `
    SELECT order_id, status, customer_id, order_date::TEXT AS order_date
    FROM public.orders
    WHERE org_id = $1 AND order_id = $2
    LIMIT 1
    `,
    [orgId, orderId],
  );

  const existing = existingRes.rows[0];
  if (!existing) {
    return {
      ok: false as const,
      error: "Order not found.",
    };
  }

  if (existing.status === "cancelled") {
    return {
      ok: false as const,
      error: `Order ${existing.order_id} is already cancelled.`,
    };
  }

  const previousStatus = existing.status;
  await db.query(
    `
    UPDATE public.orders
    SET status = 'cancelled'
    WHERE org_id = $1 AND order_id = $2
    `,
    [orgId, existing.order_id],
  );

  return {
    ok: true as const,
    order: {
      orderId: existing.order_id,
      customerId: existing.customer_id,
      orderDate: existing.order_date,
      previousStatus,
      status: "cancelled" as const,
    },
  };
}

export type DashboardPeriod = "all" | "last_30_days" | "last_90_days" | "ytd";

function periodStartDate(period: DashboardPeriod): string | null {
  const now = new Date();
  if (period === "last_30_days") {
    return new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  }
  if (period === "last_90_days") {
    return new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
  }
  if (period === "ytd") {
    return `${now.getUTCFullYear()}-01-01`;
  }
  return null;
}

export async function getSalesDashboard(
  db: SqlExecutor,
  orgId: string,
  period: DashboardPeriod,
) {
  const startDate = periodStartDate(period);
  const params: unknown[] = startDate ? [orgId, startDate] : [orgId];
  const dateFilter = startDate ? "AND o.order_date >= $2::date" : "";

  const kpiRes = await db.query(
    `SELECT
       COUNT(DISTINCT o.order_id) FILTER (WHERE o.status <> 'cancelled')::int AS orders,
       COALESCE(SUM(oi.quantity) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS units_sold,
       COALESCE(SUM(oi.quantity * oi.unit_price_cents) FILTER (WHERE o.status <> 'cancelled'), 0)::bigint AS revenue_cents,
       COUNT(DISTINCT o.order_id) FILTER (WHERE o.status = 'pending')::int AS pending_orders
     FROM public.orders o
     LEFT JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 ${dateFilter}`,
    params,
  );

  const custRes = await db.query(
    `SELECT
       c.customer_name AS name,
       COUNT(DISTINCT o.order_id)::int AS orders,
       COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
     FROM public.orders o
     JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status <> 'cancelled' ${dateFilter}
     GROUP BY c.customer_id, c.customer_name
     ORDER BY revenue_cents DESC
     LIMIT 5`,
    params,
  );

  const prodRes = await db.query(
    `SELECT
       p.product_name AS name,
       COUNT(DISTINCT o.order_id)::int AS orders,
       COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
     FROM public.orders o
     JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     JOIN public.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE o.org_id = $1 AND o.status <> 'cancelled' ${dateFilter}
     GROUP BY p.product_id, p.product_name
     ORDER BY revenue_cents DESC
     LIMIT 5`,
    params,
  );

  const importRes = await db.query(
    `SELECT import_id, status
     FROM public.order_imports
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId],
  );

  const reportRes = await db.query(
    `SELECT report_id, status
     FROM public.sales_reports
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId],
  );

  const kpi = (kpiRes.rows[0] ?? {}) as Record<string, unknown>;
  const latestImp = importRes.rows[0] as { import_id: string; status: string } | undefined;
  const latestRep = reportRes.rows[0] as { report_id: string; status: string } | undefined;

  return {
    period,
    kpis: {
      orders: Number(kpi.orders ?? 0),
      unitsSold: Number(kpi.units_sold ?? 0),
      revenueUsd: Number(kpi.revenue_cents ?? 0) / 100,
      pendingOrders: Number(kpi.pending_orders ?? 0),
    },
    topCustomers: (custRes.rows as Array<{ name: string; orders: number; revenue_cents: string | number }>).map(
      (r) => ({
        name: r.name,
        orders: Number(r.orders),
        revenue_usd: Number(r.revenue_cents) / 100,
      }),
    ),
    topProducts: (prodRes.rows as Array<{ name: string; orders: number; revenue_cents: string | number }>).map(
      (r) => ({
        name: r.name,
        orders: Number(r.orders),
        revenue_usd: Number(r.revenue_cents) / 100,
      }),
    ),
    latestImport: latestImp ? { importId: latestImp.import_id, status: latestImp.status } : null,
    latestReport: latestRep ? { reportId: latestRep.report_id, status: latestRep.status } : null,
  };
}


