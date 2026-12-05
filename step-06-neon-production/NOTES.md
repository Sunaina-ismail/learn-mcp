Live MCP URL: `https://learn-mcp-step-06.sunaina-ismail.workers.dev/mcp`

# Step 06 — Production Data Tools on Neon: Hyperdrive, Writes & Row-Level Security (`learn-mcp-step-06`)

Step 06 upgrades the Step 05 sales server for concurrent production clients: **Cloudflare Hyperdrive** connection pooling with edge SQL caching disabled, separate Neon branches (`step-06` production and `step-06-dev` dev), a least-privilege connector role (`stockroom_app`), paginated reads (`list_orders`), compact summaries (`get_sales_summary`), a transactional write tool (`create_order`), and forced Postgres **Row-Level Security (RLS)** on every business table.

---

## 1. Hyperdrive, Branches & Two Roles

- **Hyperdrive (`learn-mcp-step-06-pg`, ID `85bf87ade9494cc4afc81fece9627728`)**:
  - Points at Neon's direct (non-pooler) `step-06` production endpoint over TLS (`sslmode=require`) so Hyperdrive manages connection pooling across short-lived Worker requests without hitting Neon's connection limits.
  - **Why `--caching-disabled` is mandatory (Book Lesson 19.9):** Hyperdrive's default SQL query cache keys queries without awareness of transaction-scoped `set_config('app.tenant_id', ...)`. Leaving caching enabled could return Company A's cached query result to Company B. Turning caching off keeps connection pooling fast while forcing every query to hit Neon inside its tenant-scoped transaction.
- **Neon Branches**:
  - `step-06`: Production branch bound through Hyperdrive for the deployed Worker.
  - `step-06-dev`: Development branch used locally via `.dev.vars` (`DATABASE_URL` & `APP_DATABASE_URL`).
- **Two Database Roles**:
  - `neondb_owner`: Migration/DDL owner role used only by `npm run db:migrate`, `npm run db:seed`, and `npm run db:setup-role`.
  - `stockroom_app`: Least-privilege runtime connector role (`NOCREATEDB NOCREATEROLE NOBYPASSRLS`) used by Hyperdrive and the Worker. It can only `SELECT, INSERT, UPDATE, DELETE` business rows (`public.*`) and read `staging.*` tables — no DDL, no `TRUNCATE`, no `schema_migrations` access, and no `BYPASSRLS`.

---

## 2. Forced Row-Level Security & Lesson 19.10 Gap Closures

Migration [`0005_rls_and_roles.sql`](db/migrations/0005_rls_and_roles.sql) applies `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` to all 10 tables (`public.customers`, `public.categories`, `public.products`, `public.orders`, `public.order_items`, and `staging.*`):

```sql
USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
```

- **`forTenant(connectionString, orgId, fn)`** ([`src/db.ts`](src/db.ts)) opens a `pg.Client` request transaction (`BEGIN`), executes `SELECT set_config('app.tenant_id', $1, true)` from the verified Better Auth token + D1 `member` lookup, runs the tool queries, commits on success (or rolls back on error), and closes cleanly. Because `is_local = true`, a pooled Hyperdrive connection never carries `app.tenant_id` into the next request, and any query without `set_config` fails closed (`0` rows).
- **Gaps closed beyond RLS (Book Lesson 19.10):**
  1. **Company in every key:** Every PK and FK includes `org_id`.
  2. **Identical "not found" errors:** `create_order` returns `"Customer not found."` or `"Product not found or inactive."` whether the ID is missing or belongs to another company.
  3. **No `SECURITY DEFINER` or un-invoked views:** `PUBLIC` schema/function execution is revoked and no views or `SECURITY DEFINER` functions are exposed to `stockroom_app`.
  4. **No `TRUNCATE`:** `TRUNCATE` is explicitly revoked on all tables from `stockroom_app` and `neondb_owner` because RLS does not apply to `TRUNCATE`.
  5. **Hyperdrive caching disabled:** Created with `--caching-disabled=true`.
  6. **No row/PII data in logs:** Error messages and console logs never print customer names, rows, or secrets.

---

## 3. MCP Tools

1. `list_orders` (`readOnlyHint: true`) — Filters by `status`, `customerId`, `productId`, `dateFrom`, `dateTo`, and pages newest-first via keyset cursor pagination (`limit` 1–25, `nextCursor`).
2. `get_sales_summary` (`readOnlyHint: true`) — Aggregated totals and breakdown grouped by `month`, `product`, or `customer` with optional date bounds.
3. `create_order` (`readOnlyHint: false`) — Strict Zod validation + atomic transaction inserting into `public.orders` and `public.order_items`, copying `products.current_price_cents` into `order_items.unit_price_cents`.
4. `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` — Carried forward from Step 05/04 and executed through `forTenant` + Hyperdrive.

---

## 4. Data Matrix, Query Check & Planted Bug Verification

[`db/verify-rls-matrix.ts`](db/verify-rls-matrix.ts) runs against live Neon as `stockroom_app` (`NOBYPASSRLS`) with two test companies (`org_matrix_a` and `org_matrix_b`) across all business/staging tables and tool functions, plus a query-level check in both `db/verify-rls-matrix.ts` and `test/index.test.ts`. Auth uses Step 06's own D1 database (`learn-mcp-step-06-auth`).

Which check catches which planted bug:
1. **Broken `WITH CHECK` (`WITH CHECK (true)`):** Caught by the **RLS Data Matrix** (`INSERT INTO public.orders` with `orgB` while scoped to `orgA` must fail with SQLSTATE `42501`).
2. **Query outside `forTenant` (missing `set_config`):** Caught by the **RLS Data Matrix** (`SELECT COUNT(*) FROM <table>` with no `app.tenant_id` must return `0` rows, fail-closed), alongside `TRUNCATE` / `schema_migrations` / DDL denial (`42501`).
3. **Missing `WHERE org_id = $1` inside a tool query:** The **RLS Data Matrix cannot catch this alone** because Postgres `FORCE ROW LEVEL SECURITY` (`USING`) still hides Company B's rows. The **Query Check** (inspecting all 20+ SQL statements in `src/sales.ts` in both `db/verify-rls-matrix.ts` and `test/index.test.ts`) catches any business query missing an explicit `org_id = $1` filter/value.

---

## 5. Verifying Requests Through Hyperdrive & Commands

```bash
# Typecheck and Workerd unit tests
npm run typecheck
npm test

# Migrate dev or prod branch (DATABASE_URL = owner role)
npm run db:migrate

# Set least-privilege connector password from APP_DATABASE_URL
npm run db:setup-role

# Run live Postgres RLS Data Matrix + 3 Planted Bugs check
npm run db:verify-rls

# Inspect Hyperdrive binding and config
npx wrangler hyperdrive get 85bf87ade9494cc4afc81fece9627728

# Production secret and deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

In the Cloudflare Dashboard under **Workers & Pages → `learn-mcp-step-06` → Bindings** (and **Storage & Databases → Hyperdrive → `learn-mcp-step-06-pg`**), live `/mcp` calls increment Hyperdrive connection and query metrics with caching disabled.

## Reflection

- **Learned:** In production Postgres on Cloudflare Workers, Hyperdrive query caching must be turned off and `forTenant()` must set `app.tenant_id` inside each transaction so pooled connections never leak another company's rows, while `FORCE ROW LEVEL SECURITY` and a `NOBYPASSRLS` role enforce isolation inside the database.
- **Hard:** Seeing why the RLS Data Matrix alone cannot catch a missing `WHERE org_id = $1` inside a query (because RLS still hides other companies' rows) and closing gaps like `TRUNCATE` and `client.on("error")`; adding the query check alongside `db:verify-rls` proved both checks work together.
- **Next on my own:** Read Step 07 (`Multi-Tenant MCP Servers and Databases`) and Chapter 18–19 in *The AI Agent Factory* to learn how a tenant router handles both shared RLS tables and dedicated enterprise databases.
