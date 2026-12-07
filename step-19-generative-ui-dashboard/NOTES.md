Live MCP Endpoint: https://learn-mcp-step-19.sunaina-stockroom-mcp.workers.dev/mcp

# Step 19 — Generative UI: An Intent-Driven Sales Dashboard

## Dedicated Step 19 Resources (Isolated)

- **Worker:** `learn-mcp-step-19` (`https://learn-mcp-step-19.sunaina-stockroom-mcp.workers.dev`) — Version `a5755678-0e56-40f8-95f5-1dbc954d99ae`
- **D1 Auth DB:** `learn-mcp-step-19-auth` (`6f697f70-5382-41b6-b3c9-9e8ca818d48e`)
- **KV Namespace:** `learn-mcp-step-19-tenant-kv` (`ecbd34b461a4481f91ccd1aed5660b4f`)
- **Queues:** `learn-mcp-step-19-order-imports` (+ `-dlq`), `learn-mcp-step-19-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-19-sales-report` (`GenerateSalesReportWorkflow`)
- **Hyperdrives (`caching: disabled`):** `3e6c85a2d16b42f1a6bdef9bf21c8153` (`neondb`), `5737347f885b4e61bb5be8d62324bcd1` (`stockroom_enterprise`)
- **Neon Branch:** `step-19` (branched from `step-18`)

## What Was Built

1. **Intent-Driven Architecture & Design (`DASHBOARD-DESIGN.md`)**
   - Mapped 10 plain-language manager, rep, and ops intents to tools, skills (`skill://monthly-sales-review/SKILL.md`), and the 6 approved MCP App widgets (`KpiDashboard`, `SalesChart`, `OrdersTable`, `OrderForm`, `TaskStatus`, `EventsFeed`).
2. **Composable Widget Library (`widgets/shared/components.tsx`)**
   - Built shared React primitives (`KpiGrid`, `KpiCard`, `Panel`, `StatusBadge`, `BarRow`) using CSS custom properties (`widgets/shared/widget.css`) and pure React text nodes (no `dangerouslySetInnerHTML`, XSS-safe).
   - Refactored `SalesChart`, `TaskStatus`, and the new `KpiDashboard` widget (`widgets/kpi-dashboard/`) to share the same component library and theme tokens.
3. **Executive KPI Dashboard Tool & Resource (`get_sales_dashboard`, `ui://stockroom/kpi-dashboard.html`)**
   - Computes server-aggregated Neon KPIs (`orders`, `unitsSold`, `revenueUsd`, `pendingOrders`, `topCustomers`, `topProducts`, latest `order_imports` & `sales_reports` status) inside `forTenant(set_config)` alongside the caller's live `UserState` Durable Object draft item count (`stub.getDraft()`).
   - Scoped with `readScope`, `readOnlyHint: true`, rate-limiting, and `auditTool`.
4. **Updated Skill & 20-Prompt Evaluation (`skills/monthly-sales-review/SKILL.md`, `evals/prompts-step19.json`, `evals/run-evals.ts`, `evals/results-step19.md`)**
   - Wired clear widget selection rules into `monthly-sales-review` and evaluated all 20 intents across **claude.ai** and **ChatGPT** using the Quratulain Zero-Cost AI Workflow.

## What Live Testing Caught & Fixed

- During the first manual run in `claude.ai`, `get_sales_dashboard` returned `column c.name does not exist` because the Neon 3NF schema names those columns `c.customer_name` and `p.product_name` (while the Vitest `pg` mock had mirrored `c.name`).
- Fixed the SQL projection in `src/sales.ts` and updated `tests/security/hardening.test.ts` to match real schema column names, then re-deployed (`a5755678-0e56-40f8-95f5-1dbc954d99ae`) and verified `20/20` PASS in both `claude.ai` and `ChatGPT`.

## Retrospective: Where Generative UI Helped vs. Where Fixed UI Was Better

- **Where Generative UI worked well:** Ad-hoc executive questions (*"how did we do overall, last 30 days, last 90 days, and top products?"*) no longer require navigating nested tabs — the model chose `KpiDashboard` for snapshots and `SalesChart` for trends and populated them straight from Neon + Durable Object state.
- **Where a fixed UI was better:** Multi-field transactional order entry (`OrderForm`), status-filtered pagination (`OrdersTable`), and high-stakes destructive confirmations (`cancel_order`, `clear_draft`) belong in deterministic fixed forms and server-enforced confirmation flows rather than open-ended UI composition.

## Verification Summary

- `npm run db:setup-role`, `npm run db:migrate:all`, `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`
- `bash scripts/check-architecture.sh` -> All 6 architecture boundary checks passed.
- `npm run typecheck` -> Exit code `0` (`6` self-contained widgets built, skills bundled, `wrangler types`, `tsc`).
- `npx vitest run --no-file-parallelism` -> `3 passed (3)` test files, `13 passed (13)` tests (including Step 19 `get_sales_dashboard`, `ui://stockroom/kpi-dashboard.html`, `notes:read` scope enforcement, UserState DO draft count, and Company B tenant isolation).
- Live probes: `GET /.well-known/oauth-protected-resource/mcp` -> `200`, `POST /mcp` (unauthenticated) -> `401`.
- Cross-client manual verification (`5QSuZWkXN3NXyLMp4Xzxvh8G7h5Lvba3`): `20/20` passed in both **claude.ai** (`claude.png`, `claude-charts.png`, `claude-ops.png`) and **ChatGPT** (`chatgpt.png`, `chatgpt-charts.png`, `chatgpt-ops.png`).

---

## Reflection

- **Learned:** Generative UI works best with a library of approved, React-safe widgets whose tool descriptions and skills make intent-to-screen mapping unambiguous while keeping all totals computed on the server.
- **Hard:** Discovering in live Claude testing that a passing mocked Vitest run can still hide a real Postgres column-name mismatch (`c.name` vs `c.customer_name`) until verified against the deployed Neon database.
- **Next on my own:** In Step 20, I will add Stripe test-mode billing, verified webhook tier changes, and distribution packaging while keeping every security and tenant boundary intact.
