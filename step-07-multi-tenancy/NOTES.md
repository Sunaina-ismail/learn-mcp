Live MCP URL: `https://learn-mcp-step-07.sunaina-ismail.workers.dev/mcp`

# Step 07 — Multi-Tenant MCP Servers and Databases (`learn-mcp-step-07`)

Step 07 makes multi-tenancy the explicit architecture of the entire Stockroom MCP server across auth, tool routing, Postgres isolation tiers, Workers KV caching, resources, prompts, and cross-tenant testing. See [`TENANCY.md`](TENANCY.md) for the full 3-model decision record and touchpoint inventory.

---

## 1. Two-Tier Hybrid Architecture

1. **`shared` tier (default):** Shared `neondb` database on Neon `step-07` branch behind Hyperdrive **`HYPERDRIVE`** (`ba01b3d774694a7795bcee2f05625df2`, caching disabled), guarded by composite `(org_id, ...)` keys + `FORCE ROW LEVEL SECURITY`.
2. **`enterprise` tier:** Dedicated `stockroom_enterprise` database on Neon `step-07` branch behind its own Hyperdrive **`HYPERDRIVE_ENTERPRISE`** (`ce29916562324bc0bebbc7620aee3152`, caching disabled), registered in `public.tenants (org_id, tier, db_binding)`.
3. **Transparent Router (`src/router.ts`):** `routeForTenant(env, tenant, fn)` chooses the Hyperdrive binding and wraps every query in `forTenant()` (`BEGIN` → `set_config('app.tenant_id', $1, true)` → query → `COMMIT`). No tool code ever branches on or inspects the tenant's tier.

---

## 2. Verified `TenantContext` & Shared Helpers (`src/tenant.ts`)

- Resolved **once per request** inside `/mcp` auth (`resolveTenantContext`) after verifying the bearer JWT AND re-checking live D1 `member` + `organization` + `user` rows:
  - `{ orgId, orgName, userId, role, email, tier, dbBinding, requestId }`
- Removed members receive `403 Forbidden` on their very next call; demoted admins lose admin-only tools immediately.
- Shared multi-tenant naming/envelope helpers for Steps 7–21:
  - `tenantKey(ctx, ...parts)` → `org:<orgId>:<part1>:...` (KV keys)
  - `tenantObjectName(ctx, name)` → `org:<orgId>:<name>` (Durable Objects)
  - `createTenantEnvelope(ctx)` → `{ orgId, userId, requestId }` (Queues, Workflows, Tasks, Events)

---

## 3. Company Settings, Members & Switching

- `list_my_companies` (`readOnlyHint: true`): lists memberships from D1 and tells users to reconnect via OAuth to act for another company (no tool switches companies on a live token).
- `get_company_settings` (`readOnlyHint: true`): reads `TENANT_KV` under `tenantKey(ctx, "settings")`, falls back to Postgres `public.company_settings`, and populates KV cache (300s TTL).
- `update_company_settings` (Admin/Owner only): upserts `public.company_settings` (`currency`, `fiscalYearStartMonth`, `salesThresholdUsd`) and clears `TENANT_KV`.
- `invite_member` & `remove_member` (Admin/Owner only): manage D1 `invitation` / `member` records for `tenant.orgId` only; removing a member invalidates their active org session and blocks their next `/mcp` call immediately.
- Order tools (`list_orders`, `get_order`, `get_sales_summary`, `create_order`), `order://{id}` resource, and `sales_briefing` prompt all flow through `routeForTenant`.

---

## 4. Verification Commands

```bash
# Run migrations (0001..0006) across BOTH shared and enterprise Neon databases
npm run db:migrate:all

# Verify real Postgres RLS Data Matrix + 3 Planted Bugs
npm run db:verify-rls

# Typecheck & run cross-tenant suite (test/index.test.ts + tests/tenancy/isolation.test.ts)
npm run typecheck
npm test

# Deploy Worker
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

Inspect **Cloudflare Dashboard → Storage & Databases → Hyperdrive** (`learn-mcp-step-07-shared` vs `learn-mcp-step-07-enterprise`) to see shared-tier queries hitting `HYPERDRIVE` and enterprise-tier queries hitting `HYPERDRIVE_ENTERPRISE`.

> **Free-plan quota note:** `learn-mcp-step-07-shared` (`ba01b3d774694a7795bcee2f05625df2`) and the `step-07` Neon branch remain live (`https://learn-mcp-step-07.sunaina-ismail.workers.dev/mcp` answers requests normally). The separate `learn-mcp-step-07-enterprise` Hyperdrive pointer (`ce29916562324bc0bebbc7620aee3152`) was retired at Step 12 to free one slot under Cloudflare's 10-Hyperdrive free-plan limit while keeping dedicated Neon verification intact via `db:verify-rls` and `tests/tenancy/isolation.test.ts`.

---

## 5. Dedicated Auth & Cache Bindings

- **D1 (`DB`):** `learn-mcp-step-07-auth` (`ab2df2eb-b9ce-48a7-8124-ca2a0f935800`)
- **KV (`TENANT_KV`):** `learn-mcp-step-07-kv` (`7d99108c01e9430882afb8010845f9c2`)
- **Cross-tenant tests:** `test/index.test.ts` and `tests/tenancy/isolation.test.ts` (Vitest)

---

## Reflection

- **Learned:** Multi-tenancy needs checks at every layer, not just in one place. Resolving `TenantContext` on every request from live D1 records, routing to the right Postgres binding, and using Postgres RLS with `tenantKey` for KV keeps every company's data separate.
- **Hard:** Keeping shared-tier and enterprise-tier databases aligned behind one router while making sure a removed member or switched company gets blocked right away took careful testing across D1, KV, and Postgres.
- **Next on my own:** Keep this same `resolveTenantContext`, `routeForTenant`, and prefix pattern from Step 08 onward, and remember that any new table or cache key must be scoped by `orgId`.

