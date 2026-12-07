# Step 19 Generative UI Eval Results (`evals/prompts-step19.json`)

- **Total Prompts:** 20 intent-to-UI prompts (`D01`–`D20`) covering `KpiDashboard`, `SalesChart`, `OrdersTable`, `OrderForm`, `TaskStatus`, `EventsFeed`, and guarded analytics/audit tools.
- **Evaluation Route:** **The Quratulain Zero-Cost AI Workflow** (`docs/quratulain-zero-cost-ai-workflow.md`) — manual zero-cost pass executed across **claude.ai** and **ChatGPT** against `https://learn-mcp-step-19.sunaina-stockroom-mcp.workers.dev/mcp` (automated `npm run evals` in `evals/run-evals.ts` is also written and verified ready when `ANTHROPIC_API_KEY` + `MCP_EVAL_TOKEN` are supplied).
- **First-Pass Catch & Fix:** On the first manual pass in `claude.ai`, `get_sales_dashboard` (`D01`–`D04`) failed with Postgres `column c.name does not exist` because `public.customers` and `public.products` use `customer_name` and `product_name` (while our Vitest `pg` mock initially mirrored `c.name`). Fixed `src/sales.ts` (`c.customer_name AS name`, `p.product_name AS name`) + mock test, redeployed Version `a5755678-0e56-40f8-95f5-1dbc954d99ae`, and re-tested all 20 cases to `20/20` PASS in both clients.

| ID | Expected Tool | Expected Widget | claude.ai | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- |
| D01 | `get_sales_dashboard` | `kpi-dashboard.html` | PASS (after SQL fix) | PASS (1st pass post-fix) | Executive KPI snapshot (`$5833.10`, 23 orders) |
| D02 | `get_sales_dashboard` | `kpi-dashboard.html` | PASS (after SQL fix) | PASS (1st pass post-fix) | Last 30 days KPIs (`$325.00`, 1 pending order) |
| D03 | `get_sales_dashboard` | `kpi-dashboard.html` | PASS (after SQL fix) | PASS (1st pass post-fix) | YTD / rolling window selector in widget |
| D04 | `get_sales_dashboard` | `kpi-dashboard.html` | PASS (after SQL fix) | PASS (1st pass post-fix) | Last 90 days KPIs (`$2019.20`, 6 orders) |
| D05 | `get_sales_summary` | `sales-chart.html` | PASS (1st pass) | PASS (1st pass) | Monthly trend chart |
| D06 | `get_sales_summary` | `sales-chart.html` | PASS (1st pass) | PASS (1st pass) | Customer breakdown chart |
| D07 | `get_sales_summary` | `sales-chart.html` | PASS (1st pass) | PASS (1st pass) | Product breakdown chart |
| D08 | `list_orders` | `orders-table.html` | PASS (1st pass) | PASS (1st pass) | Recent orders table |
| D09 | `list_orders` | `orders-table.html` | PASS (1st pass) | PASS (1st pass) | Pending filter (`ord_2026_1102`) |
| D10 | `list_orders` | `orders-table.html` | PASS (1st pass) | PASS (1st pass) | Status tabs verified inside table widget |
| D11 | `open_order_form` | `order-form.html` | PASS (1st pass) | PASS (1st pass) | Interactive form widget (6 customers, 10 SKUs) |
| D12 | `generate_sales_report` | `task-status.html` | PASS (1st pass) | PASS (1st pass) | FY 2026 report task (`rpt_*`) |
| D13 | `list_recent_events` | `events-feed.html` | PASS (1st pass) | PASS (1st pass) | Events feed widget (`Cursor: 0`) |
| D14 | `get_order` | — | PASS (1st pass) | PASS (1st pass) | Single order details (`ord_2026_1102`) |
| D15 | `answer_business_question` | — | PASS (1st pass) | PASS (1st pass) | `revenue_by_city` across 6 cities |
| D16 | `view_draft` | — | PASS (1st pass) | PASS (1st pass) | UserState DO draft inspection |
| D17 | `cancel_order` | — | PASS (1st pass) | PASS (1st pass) | Stopped safely at two-step confirmation (`confirmation_required`) |
| D18 | `search_sales_policy` | — | PASS (1st pass) | PASS (1st pass) | Grounded abstention (`abstained`) when no policy matched |
| D19 | `get_company_settings` | — | PASS (1st pass) | PASS (1st pass) | KV-cached settings (`USD`, Jan, `$1,000`) |
| D20 | `list_audit_logs` | — | PASS (1st pass) | PASS (1st pass) | 20 security audit trail entries verified |

**Summary:** `20 / 20` passed in **claude.ai** and `20 / 20` passed in **ChatGPT** after fixing the `customer_name` / `product_name` SQL projection bug caught during the initial `claude.ai` run.
