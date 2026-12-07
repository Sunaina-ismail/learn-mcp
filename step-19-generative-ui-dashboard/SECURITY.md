# Stockroom Hardened MCP — Threat Model & Security Controls (`step-16-security-hardening`)

This document is the security review and threat model for the **Stockroom Hardened MCP** remote server (`learn-mcp-step-16`). It inventories what we protect, who can attack it, every entry point, ranked risks with implemented defenses, secret rotation procedures, and the automated tests that prove each control holds.

---

## 1. Assets & Trust Boundaries

| Asset | Storage / Runtime | Confidentiality & Integrity Need |
| --- | --- | --- |
| **Signing & encryption secrets** (`BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, Neon credentials, webhook HMAC secrets) | Cloudflare Secrets / local `.dev.vars` | Must never appear in git, logs, errors, widgets, or MCP tool results. |
| **OAuth 2.1 access tokens & D1 auth store** (`user`, `session`, `organization`, `member`, `invitation`, JWKS) | Cloudflare D1 (`learn-mcp-step-16-auth`) | Tokens are bound strictly to issuer (`origin`) and audience (`${origin}/mcp`); never passed downstream. |
| **Company business & policy data** (`customers`, `categories`, `products`, `orders`, `order_items`, `policy_documents`, `policy_passages`, `company_playbooks`, `order_imports`, `sales_reports`, `event_outbox`) | Neon Postgres (Shared + Enterprise isolated DBs) via Hyperdrive | Strictly partitioned by `org_id` + transaction-scoped `set_config('app.tenant_id', $1, true)` + **Forced RLS** under non-superuser `stockroom_app` (`NOBYPASSRLS`). |
| **Append-only audit trail** (`public.audit_logs` & structured logs) | Neon Postgres + Workers Observability logs | `SELECT` + `INSERT` only for `stockroom_app` (`UPDATE`/`DELETE`/`TRUNCATE` revoked); records actor, org, role, tool, outcome, duration; zero PII/secrets. |
| **Per-user strong consistency state** (draft orders, sliding-window rate limits, webhook subscriptions) | Durable Object `UserState` (`org:<orgId>:user:<userId>`) | Keyed strictly from verified `TenantContext`, never caller input. |
| **Per-company cache & subscriber index** | Workers KV (`TENANT_KV`) | Strictly prefixed `org:<orgId>:...`; resources carry `cacheScope: "private"`, `ttlMs: 0`. |
| **Background execution** (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`, `GenerateSalesReportWorkflow`, DO alarms) | Cloudflare Queues, Workflows, DO | User-triggered work carries `TenantEnvelope` and re-verifies live D1 membership/role immediately before acting; unattributed timers use explicit `service:*` identity. |

---

## 2. Attackers & Entry Points

- **Attacking principals:**
  1. Unauthenticated internet clients probing `/mcp`, `/.well-known/*`, or queue webhooks.
  2. Token holders presenting tokens issued by a foreign issuer, minted for another audience (e.g., billing API), expired, or missing required scopes.
  3. Confused or compromised AI models steered by prompt injections embedded in outsider-written text (CSV customer/product names, company playbooks, policy documents).
  4. Authenticated tenants attempting cross-company reads/writes via guessed `orderId`/`customerId`/`importId`, crafted `requestState`, or shared caches.
  5. Demoted or removed company members whose background queues, Workflows, or webhook subscriptions were queued before revocation.
  6. Abusive callers flooding expensive endpoints (AI embeddings, Hyperdrive queries, CSV uploads).

- **Entry points reviewed:**
  - HTTP transport & OAuth endpoints: `POST /mcp`, `/login`, `/consent`, `/api/auth/*`, `/.well-known/oauth-*`
  - 31 MCP tools (including destructive `cancel_order`, `clear_draft`, `remove_member`, `add_policy_document`)
  - MCP App resources (`ui://stockroom/*.html`) and Skills (`skill://monthly-sales-review/*`, `skill://company-playbook/SKILL.md`)
  - MCP Tasks (`tasks/get`, `tasks/update`, `tasks/cancel`) & Events (`events/subscribe`, `events/unsubscribe`, outbound signed webhooks)
  - Async consumers: `ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`, `GenerateSalesReportWorkflow`, `UserState.alarm()`

---

## 3. Ranked Risks, Fixes & Proving Tests

| Rank | Threat / Risk | Implemented Fix | Proving Test(s) |
| --- | --- | --- | --- |
| **1 (Critical)** | **Prompt injection in outsider text triggers unintended writes or destructive actions** (e.g. malicious CSV customer/product name instructs model to call `remove_member`, `cancel_order`, or `add_policy_document`) | Boundary-wrap untrusted DB/CSV/policy text in `[UNTRUSTED_DATA ...]` envelopes (`src/security.ts`), sanitize control chars, mark skills/tools as untrusted reference data, and require HMAC-sealed confirmation (`requestState` elicitation or two-call `confirmationToken` + exact typed confirmation phrase) before ANY destructive execution. | `tests/security/hardening.test.ts` — prompt-injection test imports/reads adversarial customer & product instructions, proves data is isolated, zero writes occur, and unconfirmed `cancel_order`/`remove_member` fails closed. |
| **2 (Critical)** | **Token audience / issuer / expiry replay** (valid JWT minted for billing API or foreign issuer replayed at `/mcp`) | `requireMcpAuth` verifies JWKS signature + `aud: "${origin}/mcp"` + `iss`; `validateVerifiedJwtClaims` (`src/security.ts`) enforces exact issuer, exact `${origin}/mcp` resource audience, `exp > now`, and `nbf <= now`. User tokens are never forwarded downstream (`stripUserAuthHeaders`). | `tests/security/hardening.test.ts` — refuses wrong audience token (`https://billing.stockroom.local`), foreign issuer token, expired token, and verifies outbound webhook headers never contain `Authorization`. |
| **3 (Critical)** | **Cross-tenant data leak via guessed IDs, SQL injection, shared caches, or missing RLS** | Single `resolveTenantContext` per request; all SQL inside `forTenant` transaction setting `set_config('app.tenant_id', orgId, true)` under `FORCE ROW LEVEL SECURITY`; parameterized queries (`$1..$N`); `org:<orgId>:` KV/DO prefixes; `cacheScope: "private"`; identical not-found errors. | `db:verify-rls` (`db/verify-rls-matrix.ts`) + `tests/tenancy/isolation.test.ts` — blocks Planted Bugs #1–3, blocks `UPDATE`/`DELETE`/`TRUNCATE` on `audit_logs`, confirms zero cross-org leak. |
| **4 (High)** | **Replay, tampering, expiry, or argument swapping on stateless destructive confirmation (`requestState`)** | `src/confirmation.ts` uses MCP SDK v2 `createRequestStateCodec` (`CONFIRMATION_SECRET` HMAC-SHA256, `ttlSeconds = 300`, `bind(ctx) = "${orgId}\0${userId}\0${method}"`) wired to `ServerOptions.requestState.verify`, PLUS canonical SHA-256 `argsDigest`, `tool`, and `expectedPhrase` inside the signed payload. Applied to `cancel_order`, `clear_draft`, `remove_member`, `add_policy_document`. | `tests/security/hardening.test.ts` — tests elicitation accept/decline flow, two-call fallback, tampered MAC refusal, expired TTL refusal, cross-user & cross-company `requestState` replay refusal, wrong confirmation phrase refusal, and swapped `orderId`/argument refusal. |
| **5 (High)** | **Over-privileged tools & missing OAuth scope separation** | Every tool enforces OAuth scopes via MCP SDK v2 `requireScopes` (`notes:read`, `notes:write`, `org:admin`) returning RFC 6750/9728 HTTP `403 insufficient_scope`, paired with live D1 role checks (`isAdminOrOwner`, `canImportOrders`) in handlers. | `tests/security/hardening.test.ts` — member with `notes:read` only gets HTTP `403 insufficient_scope` on write/admin tools; member with `org:admin` scope but DB role `member` still gets `403 Forbidden`. |
| **6 (High)** | **Stale authority in background Queues, Workflows, Tasks, and Event webhooks** | All async workers carry `TenantEnvelope` and re-query D1 via `resolveTenantContext` immediately before every consequential write/publish/delivery; demoted or removed users are stopped & recorded cleanly (`refused` / `cancelled` / `terminated`). | `tests/tenancy/isolation.test.ts` + `tests/security/hardening.test.ts` — tests mid-run user removal & admin demotion across Queue batch, Workflow publish step, MCP Task resume, and `EVENTS_QUEUE` webhook delivery. |
| **7 (Medium)** | **Secret leakage in logs, errors, git, or tool results** | `redactSecrets` scrubs Bearer tokens, Postgres URIs, `whsec_`, Stripe keys, and runtime env secrets from error responses & audit logs; `.gitignore` blocks `.dev.vars`. | `tests/security/hardening.test.ts` — scans errors, logs, and tool payloads to guarantee zero secret leakage even when downstream failures include connection URIs or Bearer headers. |
| **8 (Medium)** | **Cost exhaustion & resource abuse (Workers AI Neurons, Hyperdrive queries, Queues)** | Sliding-window per-user DO rate limits across ALL tool tiers (`WRITE 20/60s`, `EMBEDDING 30/60s`, `READ 120/60s`), tight Zod length/range schemas, 64 KiB CSV cap, pagination max 25, non-redirecting SSRF webhook guard. | `test/index.test.ts` + `tests/security/hardening.test.ts` — proves oversized/invalid Zod inputs fail cleanly and read, embedding, and write rate limits return `429`. |
| **9 (Low/Medium)** | **Untracked background timers / missing tamper-evident audit trail** | Append-only `public.audit_logs` table (Forced RLS, `UPDATE`/`DELETE`/`TRUNCATE` revoked) + sanitized JSON audit logs (`kind: "mcp_audit"`). Idle draft alarm runs under least-scope `service:draft-gc`. | `db:verify-rls` + `tests/security/hardening.test.ts` — verifies `list_audit_logs` admin enforcement, sanitized log structure, service alarm audit record, and `42501` refusal on audit log `UPDATE`/`DELETE`. |

---

## 4. Token Scopes (`requireScopes`) vs. Database Role Checks

- **What MCP SDK v2 `requireScopes(...)` checks:** Inspects `ctx.http.authInfo.scopes` (extracted from the verified OAuth access token's `scope` claim) *before* dispatching the tool handler. If any required scope (`notes:read`, `notes:write`, or `org:admin`) is absent, `createMcpHandler` immediately answers HTTP `403 Forbidden` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="...", resource_metadata="..."`.
- **What our database check still handles:** An OAuth access token is a snapshot minted at consent time. If an admin mints a token with `org:admin` and is later demoted to `member` (or removed from the company), their JWT still carries `org:admin` until expiry. Therefore `/mcp` and background jobs call `resolveTenantContext` against D1 on every run, and admin tools check `isAdminOrOwner(tenant.role)` **before** taking any action or issuing a confirmation challenge.

---

## 5. Sealed `requestState` Binding (`createRequestStateCodec`)

`ServerOptions.requestState.verify` is wired to `createRequestStateCodec<PendingConfirmationPayload>({ key: CONFIRMATION_SECRET, ttlSeconds: 300, bind: confirmationBindKey })`:

- `bind(ctx)` feeds `${orgId}\0${userId}\0${ctx.mcpReq.method}` into the SDK's domain-separated HMAC bind tag (`"mcp.requestState.bind:"`), ensuring the client never sees raw identity fields in `b` and any `requestState` echoed by a different user, different company, or different JSON-RPC method fails with `-32602 Invalid or expired requestState` before the handler runs.
- The signed payload (`p`) additionally seals `{ v: 1, orgId, userId, tool, argsDigest, phrase }`, where `argsDigest` is the canonical SHA-256 hex digest of `{ orgId, userId, tool, args }`. Both `input_required` elicitation retries and two-call fallback retries enforce exact match of `orgId`, `userId`, `tool`, `argsDigest`, `phrase`, and `300s` TTL.
- Forms NEVER ask for passwords, tokens, or payment card details (payment flows use URL-mode elicitation in Step 20).

---

## 6. Secrets Inventory & Rotation Runbook

Never store live secrets in git (only `.dev.vars.example` placeholders). Rotate immediately after any suspected exposure:

| Secret / Credential | Where Stored | Rotation Procedure |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | `wrangler secret put BETTER_AUTH_SECRET` / `.dev.vars` | Generate new 32-byte random hex (`openssl rand -hex 32`), update Worker secret via `npx wrangler secret put BETTER_AUTH_SECRET`, and re-authenticate active OAuth clients (existing sessions/JWT signatures invalidate safely). |
| `CONFIRMATION_SECRET` | `wrangler secret put CONFIRMATION_SECRET` / `.dev.vars` | Generate new >=32-byte random hex secret and run `npx wrangler secret put CONFIRMATION_SECRET`. Any pending confirmation tokens (max TTL 5 min) fail closed and users simply trigger a fresh confirmation. |
| **Neon Postgres (`neondb_owner` & `stockroom_app`)** | Neon Console / local `.dev.vars` / Cloudflare Hyperdrive configs | Rotate role password in Neon Console, update Hyperdrive via `npx wrangler hyperdrive update <id> --connection-string=... --caching-disabled=true` (zero downtime swap), then update `.dev.vars` for migration scripts. |
| **Cloudflare API / Workers AI Tokens** | Local shell / CI secrets (`CLOUDFLARE_API_TOKEN`, `WORKERS_AI_API_TOKEN`) | Revoke old token in Cloudflare Dashboard -> **My Profile -> API Tokens**, mint minimal-permission replacement token, and update local env / GitHub Actions secrets. |
| **Webhook Subscription Secrets** | Per-subscription in `UserState` DO (`UserEventSubscription.secret`) | Client calls `events/unsubscribe` and re-subscribes via `events/subscribe` with a new `delivery.secret`; `UserState` immediately replaces the HMAC key for subsequent webhooks. |
