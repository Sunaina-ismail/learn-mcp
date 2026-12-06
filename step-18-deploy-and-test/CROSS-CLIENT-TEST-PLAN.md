# Step 18 — Cross-Client Manual Test Plan (`claude.ai`, `Claude Desktop`, `ChatGPT`)

Production MCP URL: `https://learn-mcp-step-18.sunaina-stockroom-mcp.workers.dev/mcp`
Staging MCP URL: `https://learn-mcp-step-18-staging.sunaina-stockroom-mcp.workers.dev/mcp`

## 1. OAuth & Connection Checklist

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Connects via OAuth 2.1 + PKCE + Better Auth login | [x] | [ ] *(pending desktop install)* | [x] |
| `GET /.well-known/oauth-protected-resource/mcp` returns `200` | [x] | [x] | [x] |
| Unauthenticated `POST /mcp` returns `401` | [x] | [x] | [x] |
| `list_my_companies` shows signed-in tenant only (`67ulyE838jqc0cgOVOIKgxD2AtIQiAXl`) | [x] | [ ] *(pending desktop install)* | [x] |

## 2. Core Tools, Widgets, Security & Async Flows

| Area | Prompt / Action | Expected Tool & Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Read + Table | "Show my recent orders" | `list_orders` + `orders-table.html` | [x] | [ ] | [x] |
| Details | "Show full details for order `ord_2026_1102`" | `get_order` | [x] | [ ] | [x] |
| Analytics Charts | "Show monthly sales chart" | `get_sales_summary` + `sales-chart.html` | [x] | [ ] | [x] |
| Interactive Form | "Open the interactive order form" | `open_order_form` + `order-form.html` | [x] | [ ] | [x] |
| Draft + Confirmation | "Add item to draft, clear draft" | `add_to_draft`, `clear_draft` (confirmation gate) | [x] | [ ] | [x] |
| Atomic Order + Cancel Guardrail | "Create small order, then try cancelling it and stop at confirmation" | `create_order`, `cancel_order` (`confirmation_required`) | [x] | [ ] | [x] |
| Task + Events | "Generate sales report widget, show recent events feed" | `generate_sales_report` (`task-status.html`), `list_recent_events` (`events-feed.html`) | [x] | [ ] | [x] |
| Retrieval Grounding | "Search sales policy for refund rules" | `search_sales_policy` (grounded abstention) | [x] | [ ] | [x] |
| Audit Trail | "Show my latest security audit logs" | `list_audit_logs` | [x] | [ ] | [x] |
