# Architecture Boundaries (`learn-mcp-step-20`)

When coding agents write most changes, nobody reads every line. These rules define the structural boundaries of `step-20-billing-and-distribution/` and are enforced automatically by `scripts/check-architecture.sh` in CI.

> **Governance Rule:** Never modify a rule in `ARCHITECTURE.md` and the application code it governs in the same commit.

## Enforced Boundaries

1. **Rule A1 — Single Database & Tenant Transaction Boundary (`src/db.ts`, `src/router.ts`):**
   - Only `src/db.ts` and `src/router.ts` may import `pg` (`@neondatabase/serverless` is allowed only in `db/` CLI migration/seed scripts) or call `set_config('app.tenant_id', ...)`.
   - Tools, resources, prompts, skills, workflows, and widgets (`src/index.ts`, `src/sales.ts`, `src/company.ts`, `src/retrieval.ts`, `src/skills.ts`, `src/imports.ts`, `src/workflows.ts`, `src/tasks.ts`, `src/events.ts`, `src/billing.ts`, `widgets/**`) must NEVER import `pg` or open raw database connections directly.
   - **Central Billing Registry Decision:** All billing tables (`public.tenants`, `public.stripe_checkout_sessions`, `public.stripe_webhook_events`, `public.stripe_session_lookup`) live under Forced RLS in the shared central registry (`runInSharedTenantDb`) so webhook handlers resolve `org_id` deterministically across both shared and enterprise tiers without exposing enterprise connection strings before tenant resolution.

2. **Rule A2 — Tenant Key & Durable Object Naming (`src/tenant.ts`, `src/user-state.ts`):**
   - Workers KV keys (`org:<orgId>:...`) and Durable Object instance lookups (`idFromName(...)`) may only be built through `tenantKey` / `tenantObjectName` in `src/tenant.ts` and `getUserStateStub` in `src/user-state.ts`.

3. **Rule A3 — Secret Access Boundary (`src/index.ts`, `src/auth.ts`):**
   - `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` may only be read from `env` in `src/index.ts` (and referenced in `src/env.d.ts` / `src/security.ts` redaction). Business modules and `widgets/` must never read runtime secrets from `env`.

4. **Rule A4 — No Caller-Supplied Tenant or User IDs in Tool Inputs:**
   - No MCP tool `inputSchema` may define `orgId` or `userId` fields. Tenant identity comes solely from the verified token and `resolveTenantContext` per request.

5. **Rule A5 — Widget Sandbox Isolation (`widgets/`):**
   - React widgets in `widgets/` communicate exclusively through `@modelcontextprotocol/ext-apps` and must never import `pg`, `cloudflare:workers`, `better-auth`, or server modules under `src/`.
