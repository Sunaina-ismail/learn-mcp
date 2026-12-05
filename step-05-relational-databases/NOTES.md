Live MCP URL: `https://learn-mcp-step-05.sunaina-ismail.workers.dev/mcp`

# Step 05 — Relational Databases & Normalization (`learn-mcp-step-05`)

Step 05 replaces the temporary Cloudflare Workers KV notes storage with a multi-tenant normalized **Neon Postgres** sales database while keeping Better Auth + Cloudflare D1 (`learn-mcp-step-05-auth`) authentication and organization scoping from Step 04.

---

## 1. Normalization Walkthrough: Flat Table -> 1NF -> 2NF -> 3NF

### Stage 0: Unnormalized Flat Table (`staging.flat_sales`, `0001_staging_flat_sales.sql`)
`staging.flat_sales` models a raw spreadsheet export with 24 sales rows spanning a full year (`2025-12` through `2026-11`) for `org_demo`:
- **Update anomaly**: `Karachi Foods` (`cust_karachi_foods`) appears as `'Karachi'` in 5 rows and `'Lahore'` in row 14 because updating a customer's city in one row does not update the others. `Sunflower Oil 1L` (`prod_oil_1l`) appears with different prices (`850`, `875`, `900` cents) with no distinction between current catalog price and historical sale price.
- **Insert anomaly**: Cannot add a new product, category, or customer until an order is placed for them.
- **Delete anomaly**: Deleting the only order row for an item or customer erases the last record of that product or customer.

### First Normal Form — 1NF (`staging.sales_1nf`, `0002_1nf.sql`)
- **Violation fixed**: Multi-valued comma-separated cells in `staging.flat_sales` (`product_ids`, `product_names`, `category_names`, `quantities`, `unit_prices_cents` on multi-item orders such as `ord_2025_1201`, `ord_2026_0102`, `ord_2026_0302`, `ord_2026_0502`, `ord_2026_0702`, `ord_2026_0902`).
- **Fix**: Split comma-separated cells via `unnest(string_to_array(...)) WITH ORDINALITY` into atomic one-item-per-row records keyed by `(org_id, order_id, line_num)`.

### Second Normal Form — 2NF (`staging.orders_2nf`, `staging.products_2nf`, `staging.order_items_2nf`, `0003_2nf.sql`)
- **Violation fixed**: Partial dependencies on the composite primary key `(org_id, order_id, line_num)`. Attributes like `order_date`, `order_status`, `customer_id`, `customer_name`, and `customer_city` depend only on `(org_id, order_id)`, while `product_name` and `category_name` depend only on `(org_id, product_id)`.
- **Fix**: Split into three tables so every non-key column depends on the **whole** primary key of its table.

### Third Normal Form — 3NF (`public.customers`, `public.categories`, `public.products`, `public.orders`, `public.order_items`, `0004_3nf.sql`)
- **Violation fixed**: Transitive dependencies inside 2NF tables:
  - In `staging.orders_2nf`, `(org_id, order_id) -> customer_id -> (customer_name, customer_city)`.
  - In `staging.products_2nf`, `(org_id, product_id) -> category_name`.
- **Fix**: Extracted `public.customers` and `public.categories` so every non-key attribute depends directly on **the key, the whole key, and nothing but the key**.

### Deliberate Copy Kept on Purpose: Historical `unit_price_cents`
`public.order_items.unit_price_cents` intentionally copies the unit price at order time alongside `public.products.current_price_cents`:
- Updating a catalog price (for example, `Sunflower Oil 1L` moving from `850` cents to `875` cents to `900` cents) updates `public.products.current_price_cents` without silently altering historical revenue or past customer invoices in `public.order_items`.

---

## 2. Entity-Relationship Diagram (Multi-Tenant 3NF)

Every table includes `org_id` in its primary key (`(org_id, ...)`), and every foreign key includes `org_id` so cross-tenant references are structurally impossible in Postgres.

```mermaid
erDiagram
    customers {
        text org_id PK
        text customer_id PK
        text customer_name UK
        text city
        timestamptz created_at
    }
    categories {
        text org_id PK
        text category_id PK
        text category_name UK
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku UK
        text product_name
        int current_price_cents
        bool is_active
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
        timestamptz created_at
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        int line_num PK
        text product_id FK
        int quantity
        int unit_price_cents
    }

    categories ||--o{ products : "has (org_id, category_id)"
    customers ||--o{ orders : "places (org_id, customer_id)"
    orders ||--|{ order_items : "contains (org_id, order_id)"
    products ||--o{ order_items : "ordered in (org_id, product_id)"
```

---

## 3. MCP Tools (All Read-Only, Parameterized, Tenant-Scoped)

1. `describe_schema` (`readOnlyHint: true`) — Returns live table definitions, column types, primary keys, foreign keys, and constraints from Postgres `information_schema`/`pg_catalog` along with 3NF & historical-price notes.
2. `answer_business_question` (`readOnlyHint: true`) — Executes one of 10 fixed, parameterized SQL queries filtered by the signed-in user's verified `org_id`:
   - `monthly_revenue_trend`
   - `top_products_by_revenue`
   - `top_customers_by_spend`
   - `revenue_by_category`
   - `revenue_by_city`
   - `order_status_summary`
   - `price_drift_comparison`
   - `repeat_customers`
   - `category_monthly_breakdown`
   - `average_order_value_by_customer`
3. `compare_designs` (`readOnlyHint: true`) — Compares `staging.flat_sales` against the `public` 3NF tables for the caller's `org_id`, surfacing 1NF multi-product cells, customer city contradictions (e.g. `Karachi Foods`), and historical price changes vs. `current_price_cents`.
4. `list_company_members` (`readOnlyHint: true`) — Admin/owner tool carried over from Step 04 to inspect company members in D1.

The Worker never accepts SQL from the AI model and never reads `org_id` from tool inputs; `org_id` comes strictly from Better Auth token + D1 `member` verification (`requireTenantContext`).

---

## 4. Commands (Local Dev, Migrations, Seeding, Tests, Deploy)

```bash
# Install dependencies
npm install

# Run numbered SQL migrations (db/migrations/0001..0004) against DATABASE_URL in .dev.vars
npm run db:migrate

# Copy sample org_demo data into a signed-in Better Auth organization
npm run db:seed -- <org_id>

# Typecheck and test (mocked Neon HTTP layer in workerd tests)
npm run typecheck
npm test

# Production secrets (never committed to git)
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL

# Deploy Worker
npm run deploy
```

## Reflection

- **Learned:** Moving from a flat spreadsheet to 1NF, 2NF, and 3NF removes update anomalies like a customer having two cities, while keeping `unit_price_cents` on `order_items` is an intentional copy so catalog price changes never rewrite past revenue; adding `org_id` to every primary and foreign key keeps each company's rows separate in Postgres.
- **Hard:** Designing composite `(org_id, ...)` foreign keys across all five 3NF tables and testing parameterized queries without letting the AI write raw SQL; running the ordered Neon migrations, checking the 10 fixed business queries, and testing in Claude and ChatGPT confirmed everything worked.
- **Next on my own:** Read Step 06 (`Production Data Tools on Neon`) and Chapter 19 in *The AI Agent Factory* to learn how Hyperdrive connection pooling and Postgres Row-Level Security (RLS) protect shared tables.
