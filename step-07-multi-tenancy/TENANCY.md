# Tenancy Decision Record (`step-07-multi-tenancy`)

This document compares the three Postgres multi-tenancy isolation models, records the architecture chosen for Stockroom's MCP server, inventories every place tenant data is touched, and records the cross-tenant test results.

---

## 1. Comparison of Multi-Tenant Isolation Models

| Dimension | 1. Shared Schema + RLS (Pool) | 2. Schema per Tenant (Bridge) | 3. Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation boundary** | Logical boundary enforced per row via `org_id` in composite keys + Postgres `FORCE ROW LEVEL SECURITY` scoped by `set_config('app.tenant_id', $1, true)`. | Namespace boundary (`tenant_a.orders`, `tenant_b.orders`) sharing one Postgres instance and `pg_catalog`. | Physical/database boundary: separate Postgres database (or Neon project/branch), separate Hyperdrive config, and separate connection pool. |
| **Operational cost** | **Lowest** — hundreds or thousands of SMB distributors share one Postgres database and one Hyperdrive pool. | Medium — catalog bloat (`pg_class`, `pg_attribute`, autovacuum stats) grows linearly with every company. | **Highest** — each tenant consumes its own database/Hyperdrive configuration and connection pool budget. |
| **Migrations & schema rollouts** | **Simplest** — run numbered SQL migrations once on the shared database. | Hard — every migration must loop over N schemas cleanly without leaving partial state. | Moderate — `npm run db:migrate:all` iterates through all registered tenant databases (`neondb` + enterprise DBs). |
| **Noisy neighbours** | Shared I/O and CPU; mitigated via query timeouts, cursor pagination, and per-tenant KV limits/rate limits. | Shared CPU, memory, I/O, and connection pool on one Postgres server. | **Strongest isolation** — heavy analytics or writes on an enterprise DB do not lock or saturate shared tables; dedicated Neon compute/project can isolate CPU/IOPS completely. |
| **Backups & point-in-time restore** | One backup covers all shared tenants; per-company restore requires logical export/filtering. | One DB backup; schema dump works per tenant (`pg_dump -n`). | **Per-tenant backup/restore** is trivial (`pg_dump` or Neon branch restore for one tenant without affecting anyone else). |
| **Compliance & customer asks** | Suitable for most SMB/mid-market SaaS customers. | Rarely satisfies strict "dedicated database" enterprise procurement checklists. | Satisfies strict enterprise/regulated customer contracts demanding single-tenant databases and separate Hyperdrive pools. |

---

## 2. Chosen Architecture for Stockroom

Stockroom uses a **hybrid two-tier model** behind one uniform tenant router (`src/router.ts`):

1. **`shared` tier (default):** Most distributors share the pooled Neon `neondb` database through the shared `HYPERDRIVE` binding with `ENABLE` and `FORCE ROW LEVEL SECURITY` on every table. Every primary key and foreign key begins with `org_id`, and `forTenant()` runs `SELECT set_config('app.tenant_id', $1, true)` inside every transaction.
2. **`enterprise` tier:** Enterprise retailers that require database-level separation are recorded in `public.tenants (org_id, tier, db_binding)` and routed transparently through their own dedicated Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`) to a separate Neon database (`stockroom_enterprise`). The exact same numbered SQL migrations (`0001..0006`) run on both databases via `npm run db:migrate:all`.

**Crucial design invariant:** No MCP tool, resource, or prompt knows which isolation tier it is running on — tools always call the tenant router with the request's verified `TenantContext`.

---

## 3. Touchpoint Inventory (How Every Surface Gets `TenantContext`)

Every `/mcp` request passes through `requireMcpAuth` (`src/index.ts`), which verifies the Better Auth JWT, extracts `{ userId, orgId }` from claims, re-queries D1 `member` + `organization` + `user` tables (`resolveMembershipForUser`), and resolves the isolation `tier` (`resolveTenantContext`). Only after fresh DB membership verification does it create a frozen `TenantContext`:

```ts
{ userId, orgId, orgName, role, email, tier, requestId }
```

| Surface | Component | How `TenantContext` Is Applied |
| --- | --- | --- |
| **Auth / Membership** | `requireMcpAuth` + `resolveTenantContext` | Verifies bearer JWT + live D1 `member` row on every call; removed members get `403` immediately, demoted admins lose admin tools immediately. |
| **MCP Tools** | `list_orders`, `get_order`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs`, `get_company_settings`, `update_company_settings` | Never accept `orgId` or `userId` as tool input; obtain DB connection via `routeForTenant(tenant)` -> `forTenant(connStr, tenant.orgId, fn)`. |
| **Admin Org Tools** | `list_company_members`, `invite_member`, `remove_member`, `update_company_settings` | Require `tenant.role === "owner" \|\| tenant.role === "admin"`, otherwise return `403 Forbidden`; mutations target `tenant.orgId` only. |
| **Company Info Tool** | `list_my_companies` | Lists D1 memberships for `tenant.userId` only and instructs reconnecting through OAuth to act for another company (no switch-company tool). |
| **MCP Resource** | `order://{id}` (`ResourceTemplate`) | Lists and reads orders exclusively through `routeForTenant(tenant)`; missing or cross-tenant IDs throw identical `ResourceNotFoundError`. |
| **MCP Prompt** | `sales_briefing` | Scoped to `tenant.orgName`; passes verified instructions to query `get_sales_summary` and `get_company_settings` for the active company. |
| **Workers KV** | `TENANT_KV` via `tenantKey(ctx, "settings")` | All keys strictly prefixed with `org:<orgId>:...` (`org:<orgId>:settings`); cache invalidated on `update_company_settings`. |
| **Durable Objects (Step 11+)** | `tenantObjectName(ctx, name)` | Always prefixed `org:<orgId>:<name>` so per-tenant state objects never collide. |
| **Queues / Workflows / Events (Steps 12–15)** | `createTenantEnvelope(ctx)` | Carries `{ orgId, userId, requestId }` and re-verifies D1 membership before consequential work runs. |
| **Logs & Errors** | Worker handlers & tool errors | Never log row payloads, PII, or raw SQL params; missing and cross-tenant entities return identical `"not found"` messages. |

---

## 4. Cross-Tenant Isolation Test Results (`tests/tenancy/`)

Run with `npm test` (using Vitest in Cloudflare `workerd` runtime across both a `shared` company and a `dedicated` enterprise company):
- Guessed `order_id` via `get_order` from Company A against Company B (and across tiers) -> identical `"Order not found."` error.
- Guessed `order://` resource URI across companies -> `ResourceNotFoundError`.
- Guessed KV key check -> `tenantKey(ctx, "settings")` scopes exclusively to caller's `orgId`; Company A updates never affect or leak into Company B's KV cache.
- Simulated missing `WHERE` clause query -> fails closed under RLS `USING (org_id = current_setting('app.tenant_id', true))`.
- Switching company without reconnecting / invalid `orgId` in token claims -> HTTP `403`.
- Access immediately after `remove_member` -> next `/mcp` call rejected with HTTP `403`.
- Demoted admin calling `update_company_settings` / `invite_member` / `remove_member` -> `403 Forbidden`.
- Tool schema check -> confirms zero tools accept `orgId`, `org_id`, `userId`, or `user_id` as inputs.
