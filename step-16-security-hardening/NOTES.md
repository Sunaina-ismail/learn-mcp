Live MCP Endpoint: https://learn-mcp-step-16.sunaina-ismail-mcp.workers.dev/mcp

# Step 16 — Security Hardening for MCP Servers

## What Was Built

1. **Threat Model & Traceability (`SECURITY.md`)**
   - Documented assets, attackers, trust boundaries, entry points, ranked risks (`1–9`), implemented defenses, `requireScopes` vs D1 role verification, sealed `requestState` binding contract, and secret rotation runbook.

2. **Token Audience, Issuer, Expiry & No Passthrough (`src/security.ts`, `src/index.ts`, `src/events.ts`)**
   - Enforced defense-in-depth `validateVerifiedJwtClaims` checks after `requireMcpAuth` (exact issuer, exact `${origin}/mcp` resource audience, `exp > now`, `nbf <= now`).
   - Added `stripUserAuthHeaders` on outbound HTTP calls (`events.ts`) so caller `Authorization`, `Cookie`, and `DPoP` headers are never forwarded to downstream services.
   - Added `redactSecrets` across recoverable error responses and structured audit logs.

3. **Per-Tool Scopes & Destructive Action Confirmation (`src/confirmation.ts`, `src/index.ts`, `src/sales.ts`)**
   - Attached MCP SDK v2 `requireScopes` (`notes:read`, `notes:write`, `org:admin`) to all 31 MCP tools, returning RFC 6750/9728 `403 insufficient_scope` challenges when a scope is absent while keeping live D1 `isAdminOrOwner` / `canImportOrders` checks in handlers.
   - Added `cancel_order` (`destructiveHint: true`) and protected `cancel_order`, `clear_draft`, `remove_member`, and `add_policy_document` with `createRequestStateCodec` (`CONFIRMATION_SECRET` HMAC-SHA256, `ttlSeconds: 300`, `bind(ctx)` on `orgId`, `userId`, and RPC method, plus canonical SHA-256 `argsDigest` and exact phrase verification).
   - Supports both `2026-07-28` form-mode `input_required` elicitation (`ServerOptions.requestState.verify`) and a plain two-call `confirmationToken` + `confirmText` fallback.

4. **Prompt Injection Defense, Rate Limits & Append-Only Audit Trail (`src/audit.ts`, `db/migrations/0014_audit_logs.sql`, `src/user-state.ts`)**
   - Boundary-wrapped outsider/DB strings with `[UNTRUSTED_DATA]` markers and `UNTRUSTED_DATA_RULE`, keeping React widgets free of raw HTML injection.
   - Added sliding-window `UserState` rate limits for read (`120/60s`) and Workers AI embedding (`30/60s`) tools alongside the existing write rate limit (`20/60s`).
   - Added append-only `public.audit_logs` under Forced RLS (`SELECT`, `INSERT` only for `stockroom_app`; `UPDATE`/`DELETE`/`TRUNCATE` revoked), sanitized JSON audit logs, `list_audit_logs` admin tool, and `service:draft-gc` service-identity logging on DO draft expiration alarms.

## Dedicated Step 16 Resources (Isolated)

- **Worker:** `learn-mcp-step-16` (`https://learn-mcp-step-16.sunaina-ismail-mcp.workers.dev`)
- **D1:** `learn-mcp-step-16-auth` (`ba40ce44-5ed3-4eb9-8478-29df6d02c904`)
- **KV:** `learn-mcp-step-16-tenant-kv` (`a39cf3f96efb4c3e972a8e621cf7924a`)
- **Queues:** `learn-mcp-step-16-order-imports` (+ `-dlq`), `learn-mcp-step-16-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-16-sales-report` (`GenerateSalesReportWorkflow`)
- **Hyperdrives:** `learn-mcp-step-16` (`0daaf9371a4d4c5981e5f8fa32090219`), `learn-mcp-step-16-enterprise` (`5674f761810d488abd600af38cd8f11b`)
- **Neon Branch:** `step-16` (branched from `step-15`, migrated via `0014_audit_logs.sql` on both `neondb` and `stockroom_enterprise`)
- **Secrets:** `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` (set via `wrangler secret put`)
- **Compatibility Date:** `2026-11-30` (newest supported by bundled `workerd` in `wrangler@4.168.0`)

## Verification Summary

- `npm run db:migrate:all` -> Applied `0014_audit_logs.sql` on `[shared]` (`neondb`) and `[enterprise]` (`stockroom_enterprise`).
- `npm run db:setup-role` & `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.` (including `public.audit_logs` Forced RLS and `UPDATE`/`DELETE`/`TRUNCATE` denial).
- `npm run typecheck` -> Exit code `0` (5 self-contained widgets + skills + TypeScript 7.0.2).
- `npx vitest run --no-file-parallelism` -> `3 passed (3)` test files, `13 passed (13)` tests (`test/index.test.ts`: 9, `tests/tenancy/isolation.test.ts`: 2, `tests/security/hardening.test.ts`: 2).

## Client Testing Evidence

- `claude.png` — Claude `list_orders` interactive widget + cross-tenant refusal explanation
- `claude-refusal.png` — Claude `get_order("ord_fake_other_company")` → `Order not found.`
- `claude-confirmation.png` — Claude `cancel_order` pausing at HMAC-sealed confirmation step (5-minute expiry)
- `chatgpt.png` — ChatGPT `list_orders` + `list_audit_logs` showing `two_call_confirmation_required`, `not_found`, and zero secret/PII leakage
- `chatgpt-orders.png` — ChatGPT `OrdersTable` MCP App widget rendering live company orders

---

## Reflection

- **Learned:** Model instructions alone cannot stop prompt injection or confused-deputy writes — deterministic server controls (`requireScopes`, live D1 role checks, `[UNTRUSTED_DATA]` boundaries, and HMAC-sealed `createRequestStateCodec` confirmations bound to company, user, tool, arguments, and TTL) enforce safety regardless of what text the model reads.
- **Hard:** Supporting both 2026-07-28 `input_required` elicitation and clients without elicitation cleanly on a stateless Cloudflare Worker without leaking capability errors or breaking `outputSchema` validation.
- **Next on my own:** In Step 17, I will add live Claude API MCP connector evals, architecture boundary checks, and structured observability traces.
