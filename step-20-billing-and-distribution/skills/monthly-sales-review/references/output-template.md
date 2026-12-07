# Monthly Sales Review — Report Template

Use this structure when summarizing the monthly review alongside rendered MCP App widgets:

## Executive Snapshot
- **Company:** `<orgName>` (Currency from `get_company_settings`)
- **Review Period:** `<dateFrom .. dateTo>` (or all recorded months)
- **KPIs:** `<totalOrders>` non-cancelled orders | `<totalUnits>` units | `$<totalRevenueUsd>` total revenue

## Performance Highlights
- **Top Month / Trend:** Compare best and weakest months from `get_sales_summary`.
- **Top Customers & Products:** Call out concentration risks or repeat buyers.

## Orders & Threshold Exceptions
- List any `pending` or high-value orders near/above `salesThresholdUsd` from `list_orders` / `get_order`.
- Note any policy constraints with exact `<documentId>:<line>` citations from `search_sales_policy`.

## Recommended Actions
- Concrete follow-ups aligned with the quoted sign-off steps in `skill://company-playbook/SKILL.md`.
