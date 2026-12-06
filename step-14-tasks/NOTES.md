Live MCP URL: https://learn-mcp-step-14.sunaina-ismail-mcp.workers.dev/mcp

## Step 14: Long-Running Work with MCP Tasks (`learn-mcp-step-14`)

### Architecture & MCP Tasks Extension (`io.modelcontextprotocol/tasks`)
- **Isolated Step 14 Resources (`wrangler.jsonc`):**
  - Deployed to Cloudflare Account #2 (`sunaina-ismail-mcp.workers.dev`) on a dedicated Neon branch (`step-14` in `stockroom-mcp-part2`, branched from `step-13`), with isolated D1 (`learn-mcp-step-14-auth`), KV (`be9bcee076144e87ac243c5138e171ae`), Queues (`learn-mcp-step-14-order-imports` + `-dlq`), Workflow (`learn-mcp-step-14-sales-report`), and Hyperdrive configs (`HYPERDRIVE` `07ae753ca863481592bb17aae18c2995`, `HYPERDRIVE_ENTERPRISE` `067c1c19b6e744a2bf7071d167e3249b`).
  - `compatibility_date` stays pinned at `2026-11-30` in `wrangler.jsonc` because that is the newest compatibility date supported by the bundled `workerd` runtime binary in `wrangler@4.168.0` (noted inline in JSONC).
- **MCP Tasks Interface (`src/tasks.ts`, `src/workflows.ts`, `src/index.ts`):**
  - Server advertises `extensions: { "io.modelcontextprotocol/tasks": {} }` (plus `tasks` 2025 compatibility capability on legacy handshakes).
  - **`generate_sales_report` (`execution.taskSupport = "optional"`):**
    - Accepts `fiscalYear`, `months` (`1..36`, default `12`), and `requireApproval` (default `false` for Tasks).
    - Durably inserts a `public.sales_reports` row (`db/migrations/0012_task_reports.sql`, Forced RLS by `org_id`) and creates a `GenerateSalesReportWorkflow` instance (`SALES_REPORT_WORKFLOW`).
    - When the request declares `io.modelcontextprotocol/tasks` (`clientSupportsMcpTasks`), returns a `CreateTaskResult` (`resultType: "task"`, `taskId`, `status: "working"`, `pollIntervalMs: 1500`, `ttlMs`).
    - For clients without MCP Tasks capability, returns a standard `CallToolResult` linked to the **`TaskStatus`** MCP App widget (`ui://stockroom/task-status.html`), while Step 13 fallback tools (`start_sales_report`, `get_report_status`, `approve_report`) remain fully operational.
  - **`tasks/get`:** Enforces both company isolation (Forced RLS + `org_id`) and starter user ownership (`startedByUserId === tenant.userId`), returning progress metadata (`progressPercent`, `currentStep`), `inputRequests` when `input_required`, or final `CallToolResult` with `_meta.ui` (`ui://stockroom/task-status.html`) when `completed`.
  - **`tasks/cancel`:** Verifies company and user ownership, calls `instance.terminate()` on the live Cloudflare Workflow, and updates `public.sales_reports` to `status = 'cancelled'`.
  - **`> 12` Month Large-Report Guard (`input_required` + `tasks/update`):**
    - When `months > 12`, the Workflow counts matching orders/line items in Neon, stores a `confirm_large_report` elicitation (`elicitation/create`) in `public.sales_reports` (`status = 'waiting_input'`), and pauses via `step.waitForEvent("wait-for-large-report-confirmation")`.
    - `tasks/update` reads lifted `ctx.mcpReq.inputResponses` (or `params.inputResponses`), validates ownership and live D1 `member` status, and forwards confirmation/cancellation to the waiting Workflow.
    - Upon resuming in `verify-starter-after-input-and-continue`, the Workflow re-checks D1 `member` status for the task starter; if removed from D1 while waiting in `input_required`, it marks the task `cancelled` with an explicit revocation reason instead of continuing.

### Client Support Matrix Check (`2026-12-03` / `2026-12-04`)
Checked `https://modelcontextprotocol.io/extensions/client-matrix` (`client-matrix.md`) on `2026-12-03`:
- The `io.modelcontextprotocol/tasks` column is currently unlisted/blank across major host clients (`Claude (web)`, `Claude Desktop`, `Claude Code`, `ChatGPT`) and `MCP Inspector` on the community client matrix (though Anthropic announced phased Pro/Max/Ultra Tasks support starting Nov 24, 2026).
- Because host support varies by client and account rollout, `generate_sales_report` checks client capabilities per request and returns `CreateTaskResult` only when `io.modelcontextprotocol/tasks` is declared, while rendering the **`TaskStatus`** widget (`widgets/task-status/TaskStatus.tsx`) and preserving `start_sales_report` / `get_report_status` / `approve_report` fallbacks for every client.

### Verification Results
- `npm run build:widgets` bundled all 4 single-file MCP App widgets (`orders-table`, `sales-chart`, `order-form`, `task-status`).
- `npm run db:migrate:all` applied `0012_task_reports.sql` cleanly to both `neondb` and `stockroom_enterprise` on Neon branch `step-14`.
- `npm run db:verify-rls` passed real Postgres Forced RLS + 3 Planted Bugs checks (`PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`).
- `npm run typecheck` passed (`0` errors).
- `npx vitest run --no-file-parallelism` passed **2/2 test files, 10/10 tests**:
  - `test/index.test.ts`: verified `server/discover` advertises `io.modelcontextprotocol/tasks`, `tools/list` exposes `generate_sales_report` (`execution.taskSupport: "optional"`, `_meta.ui.resourceUri: "ui://stockroom/task-status.html"`), non-Tasks fallback result, `CreateTaskResult` + `tasks/get` progress/result, `tasks/cancel` terminating the Workflow, and `months: 24` -> `input_required` -> `tasks/update` aggregation across 2025 & 2026.
  - `tests/tenancy/isolation.test.ts`: verified cross-company and cross-user refusal on `tasks/get`, `tasks/cancel`, and `tasks/update` (`"Task not found."`), plus runtime D1 member removal during `input_required` cancelling the Workflow instead of continuing.
- Deployed `learn-mcp-step-14` (`a6187758-0770-4a00-bccc-25126443a732`) with `BETTER_AUTH_SECRET` configured (`POST /mcp` returns `401` Bearer challenge, `/.well-known/oauth-protected-resource/mcp` returns `200`).

### Live Client Test Results (`2026-12-04`)
- **Claude (`claude.ai` -> `https://learn-mcp-step-14.sunaina-ismail-mcp.workers.dev/mcp`):**
  - Invoked `generate_sales_report` (`fiscalYear: 2026`, `months: 12`), creating durable task `rpt_8349bb8d562d43`.
  - Rendered the **`TaskStatus`** MCP App widget (`claude.png`, `claude-2.png`), polling automatically via `get_report_status` to `100%` (`published (completed)`) with FY 2026 totals (`21` orders, `544` units, `$5,479.80` USD), top products, and monthly breakdown (`2026-01`..`2026-11`).
  - Confirmed via direct `get_report_status` follow-up call (`claude-3.png`..`claude-5.png`): `status: published`, `currentStep: completed`, `progressPercent: 100`, published `2026-12-04 15:36 UTC`.
- **ChatGPT (`chatgpt.com` -> `https://learn-mcp-step-14.sunaina-ismail-mcp.workers.dev/mcp`):**
  - Invoked `generate_sales_report` (`fiscalYear: 2026`, `months: 12`), creating durable task `rpt_87de583ccb3d47`.
  - Rendered the **`TaskStatus`** MCP App widget (`chatgpt.png`, `chatgpt-2.png`), polling live to `100%` (`published (completed)`) and displaying the matching FY 2026 totals (`21` orders, `544` units, `$5,479.80` USD), top products, and monthly breakdown.
  - Confirmed via direct `get_report_status` call (`chatgpt-3.png`..`chatgpt-6.png`): `status: published`, `progress: 100%`, `currentStep: completed`, `workflow: complete`, `publishedAt: December 4, 2026, 15:49:14 UTC`.

---

## Reflection

- **Learned:** Wrapping our Cloudflare Workflow in the standard MCP Tasks extension lets Tasks-capable clients track `working`, `input_required`, `completed`, and `cancelled` states natively via `tasks/get`, `tasks/update`, and `tasks/cancel`, while keeping `TaskStatus` and plain status tools as fallbacks.
- **Hard:** Mapping foreign or unauthorized task IDs identically to missing tasks (`"Task not found."`) and ensuring a user removed from D1 while a task pauses in `input_required` cancels the Workflow cleanly instead of continuing.
- **Next on my own:** Next I will add MCP Server Events in Step 15 so subscribed users receive real-time notifications when long jobs finish or need attention.

