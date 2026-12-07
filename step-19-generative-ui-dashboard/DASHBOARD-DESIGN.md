# Step 19 — Intent-Driven Generative UI Sales Dashboard Design

## 1. Approved Composable Widget Library (`widgets/shared/components.tsx`)

All widgets render untrusted database text strictly via React text nodes (never `dangerouslySetInnerHTML`) and share `--sr-*` CSS tokens (`widgets/shared/widget.css`):

| Widget URI | Component | Purpose |
| --- | --- | --- |
| `ui://stockroom/kpi-dashboard.html` | `KpiDashboard` | Executive KPI cards (`KpiCard`), top customers/products (`BarRow`, `Panel`), active draft count (`UserState` DO), async import/report badges (`StatusBadge`) |
| `ui://stockroom/sales-chart.html` | `SalesChart` | Time-series & breakdown bar chart (`month`, `product`, `customer`) |
| `ui://stockroom/orders-table.html` | `OrdersTable` | Cursor-paginated, filterable orders table + order detail drill-down |
| `ui://stockroom/order-form.html` | `OrderForm` | Interactive order-entry form calling `create_order` |
| `ui://stockroom/task-status.html` | `TaskStatus` | Live MCP Task + Workflow progress & report breakdown |
| `ui://stockroom/events-feed.html` | `EventsFeed` | Deduplicated outbox event feed (`order.created`, `sales.threshold_reached`) |

## 2. Ten Intents Mapped to Tools, Skills & Widgets

| # | User Intent (Plain Language) | Skill / Tool Chosen | Rendered Widget |
| --- | --- | --- | --- |
| 1 | "How did we do overall / last 90 days?" | `get_sales_dashboard(period="last_90_days")` | `KpiDashboard` |
| 2 | "Show monthly sales trend" | `get_sales_summary(groupBy="month")` | `SalesChart` |
| 3 | "Who are our top customers this year?" | `get_sales_summary(groupBy="customer")` | `SalesChart` |
| 4 | "Show pending orders that need attention" | `list_orders(status="pending")` | `OrdersTable` |
| 5 | "I want to place a new order for a customer" | `open_order_form()` | `OrderForm` |
| 6 | "Generate an FY 2026 executive sales report" | `generate_sales_report(fiscalYear=2026)` | `TaskStatus` |
| 7 | "What happened recently in the store?" | `list_recent_events()` | `EventsFeed` |
| 8 | "Run a full monthly sales review" | `skill://monthly-sales-review/SKILL.md` + `get_sales_dashboard` + `get_sales_summary` + `list_orders` | `KpiDashboard` + `SalesChart` + `OrdersTable` |
| 9 | "Show revenue by city" | `answer_business_question(questionKey="revenue_by_city")` | Structured table in chat |
| 10 | "Check my active draft and recent imports" | `get_sales_dashboard` / `view_draft` + `get_import_status` | `KpiDashboard` |
