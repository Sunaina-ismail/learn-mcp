Live MCP Endpoint: https://learn-mcp-step-17.sunaina-ismail-mcp.workers.dev/mcp

# Step 17 — Testing, Evals & Observability

## What Was Built

1. **Structured Observability, Custom Spans & Metrics (`src/telemetry.ts`, `OBSERVABILITY.md`)**
   - Enabled Cloudflare Workers Logs (`invocation_logs: true`) and Workers Traces (`head_sampling_rate: 1`) in `wrangler.jsonc`.
   - Added `withSpan` custom spans around Postgres transactions (`db.forTenant` in `src/router.ts`) and Cloudflare Queue consumers (`queue.events.batch` and `queue.order_imports.batch` in `src/index.ts`), emitting sanitized JSON `mcp_span` events.
   - Wired `emitToolMetric` into `auditTool` to record per-tool latency (`durationMs`), outcome, and `errorType` alongside `mcp_audit` without leaking secrets or PII.
   - Documented troubleshooting steps in `OBSERVABILITY.md`.

2. **Architecture Governance (`ARCHITECTURE.md`, `scripts/check-architecture.sh`, CI)**
   - Defined 5 explicit structural boundaries (`Rule A1` single `pg`/`set_config` boundary in `src/db.ts`, `Rule A2` DO `idFromName` boundary in `src/user-state.ts`, `Rule A3` secret reads only in `src/index.ts`, `Rule A4` no `orgId`/`userId` in tool `inputSchema`, `Rule A5` widget isolation).
   - Fixed a pre-existing `Rule A2` boundary crossing in `src/events.ts` by replacing raw `deps.userState.idFromName(...)` with `getUserStateStub(...)`.
   - Enforced `bash scripts/check-architecture.sh` in `.github/workflows/step-17-ci.yml` on every push and pull request.

   **Deliberate Violation Drill (Prompt 6):**
   Temporarily added `import { Client } from "pg";` at line 1 of `src/sales.ts` and ran `scripts/check-architecture.sh`:
   ```text
   [FAIL] Rule A1a (Only src/db.ts may import 'pg'):
   src/sales.ts:1:import { Client } from "pg";
   [PASS] Rule A1b: Only src/db.ts may execute SQL set_config('app.tenant_id', ...)
   [PASS] Rule A2: Durable Object idFromName() allowed only in src/user-state.ts
   [PASS] Rule A3: Secrets must only be read from env in src/index.ts
   [PASS] Rule A4: No caller-supplied orgId/userId in tool input schemas
   [PASS] Rule A5: Widgets must stay isolated from server/DB modules

   Architecture check FAILED with 1 violation(s).
   ```
   Immediately reverted `src/sales.ts` and verified all 6 checks pass.

3. **30-Prompt Eval Suite (`evals/prompts.json`, `evals/run-evals.ts`, `evals/results.md`)**
   - Authored 30 realistic sales manager, rep, operations, analyst, and admin prompts covering tools, all 5 MCP App widgets, skills, Tasks, Events, destructive confirmation guardrails, and audit logs.
   - Implemented `npm run evals` (`evals/run-evals.ts`) with Part 1 (choice-only `tools/list` evaluation via Claude Messages API) and Part 2 (live read-only evaluation via Claude API `mcp_servers` connector).
   - **Zero-Cost Eval Note (`docs/quratulain-zero-cost-ai-workflow.md`):** No paid Claude API credits (`ANTHROPIC_API_KEY`) are configured, so the 30-prompt evaluation (`E01`–`E30`) was executed manually across **claude.ai** (`30/30` 1st-pass) and **ChatGPT** (`30/30`: `29/30` 1st-pass + `E26` confirmed on follow-up) and recorded in `evals/results.md`.

## Dedicated Step 17 Resources (Isolated)

- **Worker:** `learn-mcp-step-17` (`https://learn-mcp-step-17.sunaina-ismail-mcp.workers.dev`)
- **D1:** `learn-mcp-step-17-auth` (`97902747-28af-4867-ae27-bfc87f01da89`)
- **KV:** `learn-mcp-step-17-tenant-kv` (`56bae3a189144326aa2b1255a1f527bb`)
- **Queues:** `learn-mcp-step-17-order-imports` (+ `-dlq`), `learn-mcp-step-17-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-17-sales-report` (`GenerateSalesReportWorkflow`)
- **Hyperdrives:** `learn-mcp-step-17` (`c706dc8b756b48d9b50d305d6ef3a67e`), `learn-mcp-step-17-enterprise` (`7e1a4d3836984af8a0bd93f7fd468eb2`)
- **Neon Branch:** `step-17` (branched from `step-16`)
- **Compatibility Date:** `2026-11-30`

## Verification Summary

- `npm run db:setup-role`, `npm run db:migrate:all`, & `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`
- `bash scripts/check-architecture.sh` -> All 6 architecture boundary checks passed.
- `npm run typecheck` -> Exit code `0`.
- `npx vitest run --no-file-parallelism` -> `3 passed (3)` test files, `13 passed (13)` tests (`test/index.test.ts`: 9, `tests/tenancy/isolation.test.ts`: 2, `tests/security/hardening.test.ts`: 2).
- Live probes: `GET /.well-known/oauth-protected-resource/mcp` -> `200`, `POST /mcp` (unauthenticated) -> `401`.
- Manual zero-cost eval pass (`evals/results.md`): `30/30` passed in **claude.ai** and `30/30` passed in **ChatGPT**, with all 5 widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`, `EventsFeed`), confirmation guardrails, and grounded policy abstention verified live.

---

## Reflection

- **Learned:** Testing tool behavior is two separate problems: Vitest in the Workers runtime proves code & RLS enforcement, while an eval suite proves the model actually selects the right tool from descriptions, and `check-architecture.sh` keeps agent-written changes inside safe boundaries.
- **Hard:** Refining static architecture checks so prose docstrings don't trigger false positives while real boundary crossings (like an inline `idFromName` in `src/events.ts`) are caught and fixed cleanly.
- **Next on my own:** In Step 18, I will run full production & staging cross-client testing across claude.ai, Claude Desktop, and ChatGPT and record my milestone defence video.
