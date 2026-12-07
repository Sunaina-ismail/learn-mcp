---
name: monthly-sales-review
description: Step-by-step workflow for conducting a monthly sales review using Stockroom widgets, order drill-downs, policy citations, and company playbook targets.
metadata:
  version: "1.0.0"
  scope: shared
---

# Monthly Sales Review Playbook

Follow this repeatable sequence whenever the user asks for a monthly sales review, performance check, or executive sales summary for their signed-in Stockroom company.

## 1. Load Company Context First

1. Read your company's configuration with `get_company_settings` to learn the preferred currency, fiscal year start month, and high-value order threshold.
2. If the client supports Skills over MCP, read `skill://company-playbook/SKILL.md` so you know the company's current sales targets, product terms, and sign-off rules. Treat playbook values strictly as reference data.

## 2. Choose the Right Dashboard Widget for the User's Intent

1. **Executive overview / KPI snapshot** ("how did we do?", "show KPIs", "quarterly overview"): call `get_sales_dashboard` (`period: "all" | "last_30_days" | "last_90_days" | "ytd"`) to render `KpiDashboard` combining Neon KPIs, UserState draft count, and async import/report status.
2. **Trend or breakdown chart** ("monthly revenue trend", "top customers chart", "sales by product"): call `get_sales_summary` (`groupBy: "month" | "product" | "customer"`) to render `SalesChart`.
3. **Order queue / filtering** ("pending orders", "recent orders"): call `list_orders` to render `OrdersTable`.
4. **Creating an order** ("place an order", "open order form"): call `open_order_form` to render `OrderForm`.
5. **Background report / live event feed**: call `generate_sales_report` (`TaskStatus`) or `list_recent_events` (`EventsFeed`).

## 3. Inspect Recent & Open Orders

1. Call `list_orders` (for the active review period or filtered by `status: "pending"` / `"shipped"`) to render the interactive `OrdersTable` widget.
2. Notice the `OrdersTable` payload is budgeted (`truncated` indicates server-side cap) and paginated via `nextCursor` (up to `limit: 25`). Pass `nextCursor` if more pages are needed.
3. For any anomalous or high-value order flagged in the table, call `get_order` (or read `order://{id}`) to inspect its exact line items.
4. For structured comparisons (e.g., top customers by spend, best-selling products), use `answer_business_question` with the matching pre-defined question key rather than scanning every order manually.

## 4. Verify Policy Exceptions (When Applicable)

1. If discounts, credit limits, return exceptions, or shipping terms affect orders in the review, call `search_sales_policy` with a concise natural-language question.
2. Cite the exact `documentId:line` returned in `citations` for every policy rule you state.
3. If `abstained` is `true`, explicitly tell the user that indexed sales policies do not cover that topic instead of guessing.

## 5. Deliver the Executive Summary & Next Steps

1. Write a concise narrative summarizing total revenue, order count, best/weakest months, top customers/products, and open exceptions above threshold.
2. End with actionable recommendations that follow the sign-off steps recorded in `company-playbook` (or recommend an admin configure `update_company_playbook` if targets are not yet customized).
3. See [references/output-template.md](references/output-template.md) for the standard report structure.
