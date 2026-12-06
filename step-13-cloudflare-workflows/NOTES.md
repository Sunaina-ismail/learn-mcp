Live MCP URL: https://learn-mcp-step-13.sunaina-ismail-mcp.workers.dev/mcp

## Step 13: Durable Jobs with Cloudflare Workflows (`learn-mcp-step-13`)

### Architecture & Isolation Setup
- **Dedicated Part-II Free Quotas (`docs/costs-and-cleanup.md`):** Deployed to a separate Cloudflare account (`sunaina-ismail-mcp.workers.dev`) and a dedicated Neon Postgres project (`stockroom-mcp-part2`, branch `step-13`) so Steps 01–12 stay completely untouched while preserving isolated D1 auth (`learn-mcp-step-13-auth`), Queues (`learn-mcp-step-13-order-imports` + `-dlq`), and separate Hyperdrive configs (`HYPERDRIVE` `8b2192eeacb44fcc8bfe45ca68374bf7` + `HYPERDRIVE_ENTERPRISE` `ec43693b58d3453fa8c4a9f080e05880`, both with caching disabled).
- **Workflow Class (`GenerateSalesReportWorkflow` in `src/workflows.ts`):**
  - Bound to the same MCP Worker as `SALES_REPORT_WORKFLOW` (`workflow: learn-mcp-step-13-sales-report`).
  - Receives a verified Step 07 `TenantEnvelope` (`{ orgId, userId, requestId }`), `reportId`, and `fiscalYear`.
  - Executes ordered durable steps (`step.do`), each routed through `routeForTenant` + `forTenant(set_config('app.tenant_id', ...))` against `public.sales_reports` (Forced RLS in `db/migrations/0011_sales_reports.sql`):
    1. **`verify-starter-membership-and-init`**: Re-checks live D1 `member` table that the run starter still belongs to `orgId`, then idempotently upserts `public.sales_reports` (`ON CONFLICT (org_id, report_id) DO UPDATE`).
    2. **`read-orders-page-<n>`**: Reads one year of non-cancelled orders in deterministic keyset-paginated slices (`SALES_REPORT_PAGE_SIZE = 50`) ordered by `(order_date, order_id, line_num)`. Read-only cursor pagination guarantees identical retries.
    3. **`compute-and-save-draft-report`**: Deterministically aggregates totals (`orderCount`, `lineItemCount`, `totalUnits`, `totalRevenueUsd`), monthly totals, top 10 products, and top 10 customers from the checkpointed pages, then idempotently saves `report_data`, `summary_text`, and transitions status to `waiting_approval`. Retries up to 3 times with exponential backoff on transient failures.
    4. **`settle-report-snapshot` (`step.sleep("2 seconds")`)**: Demonstrates durable zero-CPU sleep before approval wait.
    5. **`wait-for-manager-approval` (`step.waitForEvent("report-approval", timeout: "48 hours")`)**: Hibernates the Workflow instance with zero CPU usage until an admin triggers `approve_report` (or marks `refused` cleanly on timeout).
    6. **`verify-authority-and-publish`**: Right before publishing, re-checks live D1 `member` records for **both** the starter's company membership and the approver's current `owner`/`admin` role. If either lost access or the approver was demoted between approval and publish, marks `status = 'refused'` (`published_at = NULL`) with an explicit reason; otherwise idempotently publishes (`COALESCE(published_at, NOW())`).

### MCP Tools Added
- `start_sales_report` (`readOnlyHint: false`): Checks per-user write rate limit, seeds initial `running` row, creates the Workflow instance (`SALES_REPORT_WORKFLOW.create({ id: reportId, ... })`), and returns `reportId` immediately.
- `get_report_status` (`readOnlyHint: true`, `idempotentHint: true`): Combines Neon `public.sales_reports` state with live `SALES_REPORT_WORKFLOW.get(reportId).status()`, scoped strictly to `tenant.orgId`.
- `approve_report` (`readOnlyHint: false`, `idempotentHint: true`, `owner`/`admin` only): Enforces admin role (`403` for `member`) and company ownership before calling `instance.sendEvent({ type: "report-approval", ... })`.

### Watching Runs & Testing Step Retries in Cloudflare Dashboard
1. Open **Cloudflare Dashboard (`Sumayyaismailnkt@gmail.com`) -> Compute & AI -> Workflows -> `learn-mcp-step-13-sales-report`**.
2. Open **Instances** to watch live instance status transitions (`running` -> `waiting` at `wait-for-manager-approval` -> `complete`), step outputs, sleep timestamps, and approval events.
3. Click any instance's **Step History / Timeline** to see per-step durations, retry attempts, and saved outputs when a `step.do` call fails transiently and resumes from the last completed step.

### Verification Results
- `npm run db:migrate:all` applied `0001..0011` to both `neondb` and `stockroom_enterprise` on Neon project `stockroom-mcp-part2` (`step-13` branch).
- `npm run db:setup-role` configured least-privilege `stockroom_app` (`NOBYPASSRLS`), and `npm run db:verify-rls` passed (`PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed`) covering `public.sales_reports`.
- `tsc --noEmit` passed (`0` errors).
- Vitest (`vitest run --no-file-parallelism`) passed **2/2 test files, 9/9 tests**:
  - `test/index.test.ts`: tested multi-page pagination (65 line items across 50+15), `step.sleep` + `step.waitForEvent`, real `approve_report` event triggering idempotent publish.
  - `tests/tenancy/isolation.test.ts`: verified cross-company `get_report_status`/`approve_report` refusal, `member` blocked with `403`, and **runtime authority test** demoting approver to `member` in D1 before publish -> Workflow refused report without publishing.
- Deployed `learn-mcp-step-13` (`ea4218ef-27f9-4f65-bd35-13f9077da522`). Compatibility date in `wrangler.jsonc` stays pinned at `2026-11-30` because that is the newest date supported by the bundled `workerd` runtime binary in `wrangler@4.168.0` (documented cleanly inline in JSONC).

### Live Client Test Results (2026-12-03)
- **Claude (`claude.ai` -> `https://learn-mcp-step-13.sunaina-ismail-mcp.workers.dev/mcp`):**
  - Started FY 2026 sales report workflow via `start_sales_report` (`reportId`: `rpt_d388138049f04d`, `claude.png`).
  - Checked durable progress via `get_report_status`: reached `waiting_approval` (`currentStep: wait_for_approval`) with FY 2026 totals (`21` orders, `26` line items, `544` units, `$5,479.80` USD) and monthly/product/customer breakdowns (`claude-2.png`, `claude-3.png`).
  - Sent approval via `approve_report` (`approved: true`) and verified final `get_report_status`: `status = published`, `currentStep = completed`, `workflowStatus = complete`, `approvedByUserId = 8sefI5xjNZ4YS8Te8Sn66LVF36AL8whL`, `publishedAt = 2026-12-03 07:09:25 UTC` (`claude-4.png`).
- **ChatGPT (`chatgpt.com` -> `https://learn-mcp-step-13.sunaina-ismail-mcp.workers.dev/mcp`):**
  - Started FY 2026 sales report workflow via `start_sales_report` (`reportId`: `rpt_a197e55c34c741`, `status = running`, `chatgpt-2.png`).
  - Inspected via `get_report_status`: confirmed `status = waiting_approval`, `workflowStatus = waiting`, `$5,479.80 USD` (`21` orders, `544` units), plus customer/product/monthly breakdowns (`chatgpt-3.png`..`chatgpt-6.png`).
  - Sent approval via `approve_report` (`approved: true`) and verified final `get_report_status`: `status = published`, `currentStep = completed`, `workflowStatus = complete`, `publishedAt = 2026-12-03 07:30:27 UTC` (`chatgpt.png`).

---

## Reflection

- **Learned:** Cloudflare Workflows runs multi-step reports durably inside the same MCP Worker, saves completed `step.do` pages and summaries across crashes/redeploys, pauses with zero CPU via `step.sleep` and `step.waitForEvent`, and re-checks live D1 membership and admin role right before publishing.
- **Hard:** Keeping every step idempotent (`ON CONFLICT` / `COALESCE(published_at, NOW())`) and refusing the run cleanly if the approver is demoted between the approval click and the publish step.
- **Next on my own:** Next I will expose long-running jobs through the standard MCP Tasks protocol in Step 14 so any compatible client can poll and inspect progress natively.
