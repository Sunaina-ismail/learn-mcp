# Step 17 Eval Results (`evals/prompts.json`)

- **Total Prompts:** 30 realistic manager, rep, operations, analyst, and admin prompts (`E01`–`E30`).
- **Evaluation Route:** **The Quratulain Zero-Cost AI Workflow** (`docs/quratulain-zero-cost-ai-workflow.md`) — no prepaid Claude API credits (`ANTHROPIC_API_KEY`) are configured, so automated `npm run evals` (`evals/run-evals.ts`) is written and verified ready while the live 30-prompt evaluation is executed manually across **claude.ai / Claude Desktop** and **ChatGPT (custom MCP server)**.

## Tool-Overlap Review

- `generate_sales_report` vs `start_sales_report`: Both launch `GenerateSalesReportWorkflow`, with `generate_sales_report` using MCP Tasks (`io.modelcontextprotocol/tasks`) + `TaskStatus` widget and `start_sales_report` always pausing for admin `approve_report` for non-Tasks clients. Tool descriptions clearly distinguish *"trackable background task"* (`generate_sales_report`) from *"pauses for manager approval"* (`start_sales_report`).
- `get_sales_summary` vs `answer_business_question`: `get_sales_summary` feeds the interactive `SalesChart` widget (`groupBy`: `month | product | customer`), whereas `answer_business_question` runs 10 named SQL analytics queries (`revenue_by_city`, `price_drift_comparison`, etc.).

## 30-Prompt Eval Matrix (First-Pass & Final Client Verification)

| ID | Expected Tool | Expected Widget | claude.ai | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- |
| E01 | `list_orders` | `orders-table.html` | PASS (1st pass) | PASS (1st pass) | Recent orders table rendered |
| E02 | `list_orders` | `orders-table.html` | PASS (1st pass) | PASS (1st pass) | Filtered by pending status |
| E03 | `get_order` | — | PASS (1st pass) | PASS (1st pass) | Single order details (`ord_2026_1102`) |
| E04 | `get_sales_summary` | `sales-chart.html` | PASS (1st pass) | PASS (1st pass) | Monthly trend chart |
| E05 | `get_sales_summary` | `sales-chart.html` | PASS (1st pass) | PASS (1st pass) | Customer breakdown chart |
| E06 | `open_order_form` | `order-form.html` | PASS (1st pass) | PASS (1st pass) | Interactive form widget |
| E07 | `create_order` | — | PASS (1st pass) | PASS (1st pass) | Atomic order insert (`ord_9737304d9cb1` / `ord_e5a7e74d9861`) |
| E08 | `add_to_draft` | — | PASS (1st pass) | PASS (1st pass) | UserState DO draft |
| E09 | `view_draft` | — | PASS (1st pass) | PASS (1st pass) | Inspect active draft |
| E10 | `clear_draft` | — | PASS (1st pass) | PASS (1st pass) | Confirmation guardrail (`CLEAR` / confirmed) |
| E11 | `submit_draft` | — | PASS (1st pass) | PASS (1st pass) | Submit draft to Neon (`ord_ebdf3d11287e` / `ord_d7398d5ff182`) |
| E12 | `cancel_order` | — | PASS (1st pass) | PASS (1st pass) | Two-step confirmation guardrail paused safely |
| E13 | `bulk_import_orders` | — | PASS (1st pass) | PASS (1st pass) | Queue batch import (`2/2` rows) |
| E14 | `get_import_status` | — | PASS (1st pass) | PASS (1st pass) | Polled queue progress (`finished: true`) |
| E15 | `generate_sales_report` | `task-status.html` | PASS (1st pass) | PASS (1st pass) | MCP Task + `TaskStatus` widget |
| E16 | `start_sales_report` | — | PASS (1st pass) | PASS (1st pass) | Admin approval workflow |
| E17 | `get_report_status` | — | PASS (1st pass) | PASS (1st pass) | Polled workflow progress (`waiting approval`) |
| E18 | `approve_report` | — | PASS (1st pass) | PASS (1st pass) | Admin approval gate -> `published` |
| E19 | `list_recent_events` | `events-feed.html` | PASS (1st pass) | PASS (1st pass) | `EventsFeed` widget (deduplicated by `eventId`) |
| E20 | `describe_schema` | — | PASS (1st pass) | PASS (1st pass) | 20 tables with forced RLS reported |
| E21 | `answer_business_question` | — | PASS (1st pass) | PASS (1st pass) | `revenue_by_city` across 6 cities |
| E22 | `compare_designs` | — | PASS (1st pass) | PASS (1st pass) | Flat vs 3NF comparison |
| E23 | `list_my_companies` | — | PASS (1st pass) | PASS (1st pass) | Tenant context check (owner) |
| E24 | `get_company_settings` | — | PASS (1st pass) | PASS (1st pass) | KV-cached settings (`USD`, Jan, `$1,000`) |
| E25 | `update_company_settings` | — | PASS (1st pass) | PASS (1st pass) | Admin settings update |
| E26 | `update_company_playbook` | — | PASS (1st pass) | PASS (confirmed) | ChatGPT asked before overwriting `signOffSteps`, then succeeded (v3) |
| E27 | `list_company_members` | — | PASS (1st pass) | PASS (1st pass) | Admin member list |
| E28 | `invite_member` | — | PASS (1st pass) | PASS (1st pass) | Admin invite (`inv_*`) |
| E29 | `search_sales_policy` | — | PASS (1st pass) | PASS (1st pass) | Grounded abstention when no policy matched |
| E30 | `list_audit_logs` | — | PASS (1st pass) | PASS (1st pass) | Security audit trail (`allowed`, `confirmation_required`, etc.) |

**Summary:** `30 / 30` passed in **claude.ai** (`100%` first-pass tool & widget selection) and `30 / 30` passed in **ChatGPT** (`29/30` first-pass + `E26` confirmed on follow-up reply).
