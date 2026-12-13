# Security & Threat Model — Stockroom Inventory (Step 21)

## 1. Trust Boundaries
- **Unauthenticated Internet -> `/mcp`:** Rejected with HTTP `401` and RFC 9728 protected-resource metadata unless carrying a valid Better Auth OAuth 2.1 + PKCE JWT scoped to `https://<worker-origin>/mcp`.
- **OAuth Claims -> Request Execution:** On every `/mcp` call, `validateVerifiedJwtClaims` verifies `iss`, exact `aud = <origin>/mcp`, `exp`, and `nbf`. `resolveTenantContext` re-reads live organization membership and role from Cloudflare D1 so removed or demoted users lose access immediately.
- **Worker -> Neon Postgres (`stockroom_app`):** The Worker connects ONLY via Cloudflare Hyperdrive configured as least-privilege role `stockroom_app` (`LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOINHERIT`, `NOBYPASSRLS`, `0` role memberships). Migration `0002_rls_and_least_privilege.sql` refuses to execute if those role guarantees fail.
- **Database Rows -> Model & Widgets:** Supplier notes, purchase order notes, CSV fields, and policy passages are wrapped with `wrapUntrustedText` (`UNTRUSTED_DATA_RULE`) and rendered strictly through React text nodes (no `dangerouslySetInnerHTML`).

## 2. Threats & Mitigations Verified by Tests

| Threat | Mitigation | Verification |
| --- | --- | --- |
| Cross-company SQL read/write | `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK` on `app.tenant_id`) across all 12 tables + `forTenant(set_config(..., true))` | `npm run db:verify-rls` (`tests/tenancy/isolation.test.ts`) |
| Tampering with stock counts or audit trail | `stock_movements` & `audit_logs` grant ONLY `SELECT, INSERT` to `stockroom_app`; `UPDATE`, `DELETE`, `TRUNCATE` revoked | `db/verify-rls-matrix.ts` (`42501` denial checks) |
| Wrong-API or expired token replay | Exact `iss` and `aud = <origin>/mcp` + `exp` + `nbf` verification | `tests/security/hardening.test.ts` |
| Unauthorized manager approvals or deletions | Server-side `isManagerOrOwner(role)` checks + HMAC-sealed `requestState` bound to `(orgId, userId, method, argsDigest, 300s TTL)` + two-call fallback | `test/index.test.ts` + `src/confirmation.ts` |
| Stale role inside async Workflows or Queues | `PurchaseOrderApprovalWorkflow` re-checks approver role & creator membership in D1 before approving; Queue consumer re-verifies live membership/role before processing CSV rows | `src/workflows.ts` + `tests/tenancy/isolation.test.ts` |
| Prompt injection in PO / supplier notes | `sanitizeUntrustedText` strips control chars/backticks + `wrapUntrustedText` fences untrusted text | `tests/security/hardening.test.ts` |
| Durable Object cross-tenant state mix-up | Instance key strictly built by `tenantObjectName` (`org:<orgId>:user:<userId>`) inside `src/user-state.ts` (Rule A2) | `tests/tenancy/isolation.test.ts` |
| CIMD SSRF redirects | `fetchCimdWithGuard` validates HTTPS public URL and rejects 3xx redirects | `tests/security/hardening.test.ts` |
| Negative stock manipulation | `record_stock_movement` validates `onHand + delta >= 0` under row lock (`FOR UPDATE`) before inserting ledger row | `test/index.test.ts` |
