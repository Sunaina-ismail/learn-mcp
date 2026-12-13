# Client Handover Brief — Stockroom Inventory (`CLIENT.md`)

## 1. Client Profile & Discovery Notes
- **Client Name & Role:** **Abdul Hameed** (Shop Owner)
- **Business Name & Location:** **Ismail Boot House**, Naukot, Taluka Jhuddo
- **Interview & Demo Date:** **12/12/2026** (WhatsApp discovery interview + Loom walkthrough & acceptance review)
- **How They Track Stock Today (Client's Answers):**
  - **Current Tracking Method:** `"Register"` (manual paper stock register for footwear styles, sizes, and supplier orders).
  - **Biggest Loss / Pain Point:** `"Chalta items khatam hona"` — fast-selling footwear items/sizes running out of stock before replenishment.
  - **High-Value Restock Control:** `"Owners approval must hy"` — helpers/staff must get explicit owner/manager approval before placing large supplier restock orders.
  - **Team Adoption (`Claude` / `ChatGPT` + Widgets):** `"Yes will use after some practice"` — staff can adopt chat-based stock lookups, interactive widgets, and CSV catalog uploads with short onboarding practice.

### Needs Mapped to Stockroom Inventory
| Client Need (From Interview) | Stockroom Inventory Feature |
| --- | --- |
| Replace manual paper `"Register"` with live stock visibility | `list_stock` + `StockTable` widget backed by immutable `stock_movements` ledger + `bulk_import_inventory` CSV queue to load shoe shop SKUs |
| Prevent `"Chalta items khatam hona"` | `get_inventory_dashboard` (`Low Stock Replenishment Alerts`) + `Below Reorder` filter + `ReorderForm` |
| Enforce `"Owners approval must hy"` | `poApprovalThresholdUsd` (`$500`), `PurchaseOrderApprovalWorkflow`, D1 live role re-check, and HMAC-sealed `requestState` confirmation |
| Prevent counting mistakes / invalid deductions | `record_stock_movement` row-lock guard blocking negative on-hand quantities |

---

## 2. One-Page Proposal (Scope & Out of Scope)
- **In Scope:**
  - Secure multi-tenant OAuth login inside **Claude** and **ChatGPT** (`inventory:read`, `inventory:write`, `org:admin`).
  - Live SKU stock levels derived from an append-only `stock_movements` ledger, low-stock alerts, and quick count adjustments.
  - Supplier directory, interactive `ReorderForm`, `PurchaseOrderCard`, and durable manager approval Workflow for orders above `$500` (with sealed confirmations).
  - Bulk supplier CSV price-list / stock-count import (`INVENTORY_IMPORTS_QUEUE`) to onboard footwear articles, sizes, and reorder points with row-level error reporting.
  - Semantic search over supplier return/damage/delivery policies with `(documentId:line)` citations or abstention.
- **Out of Scope:**
  - Public directory monetization / Stripe SaaS self-serve billing (billed via monthly invoice).
  - Automated supplier email/WhatsApp dispatch (owner/manager sends approved PO using `PurchaseOrderCard` details).
  - POS barcode hardware integration in v1 (addressed via bulk CSV stock-count upload).

---

## 3. Pricing & Client Reaction
- **Estimated Infrastructure Cost (COGS):** **~$3–$6 / month per store** (Cloudflare Workers/D1/DO/Queues/Workflows/Workers AI + Neon Postgres — full unit breakdown in [`NOTES.md`](./NOTES.md)).
- **Quoted Monthly Invoice Price:** **PKR 8,000 / month (~$29/month)** invoiced monthly, plus optional **PKR 12,000** one-time catalog & supplier CSV onboarding.
- **Client Reaction to Price (Verbatim):** `"Normal hai"` — Abdul Hameed considered PKR 8,000/month reasonable and acceptable for a store system with alerts, approvals, and supplier rule search.

---

## 4. Live Demo Feedback
- **Live Server URL Shown:** `https://learn-mcp-step-21.sunaina-capstone.workers.dev/mcp`
- **Recorded Demo Walkthrough Shown:** https://www.loom.com/share/9e78b066a43f4643b8f2ee634d62bcd2
- **Demo Date:** **12/12/2026**
- **Observations & Handover Notes:** Demo walked through starter wholesale SKUs on the live server to demonstrate every widget and guardrail end-to-end (`StockTable`, `ReorderForm`, `PurchaseOrderCard`, `InventoryDashboard`, policy citations, and abstention). Client confirmed staff will be able to use the workflow after brief onboarding practice, and his own footwear SKUs for **Ismail Boot House** can be loaded directly via `bulk_import_inventory` CSV without changing server code.

---

## 5. Client Acceptance Tests (Client's Own Words)

| # | Acceptance Test Scenario | Verdict | Client's Own Words / Notes |
| --- | --- | --- | --- |
| 1 | Low-stock items table and replenishment alerts (`StockTable` + `InventoryDashboard`) | **Passed** | `"Pass.. 👏"` |
| 2 | Record stock sale and block invalid negative-stock deduction (`record_stock_movement`) | **Passed** | `"Best hy Pass"` |
| 3 | Submit purchase order above `$500` threshold and verify it pauses for owner/manager approval (`ReorderForm`) | **Passed** | `"Manager approval must hy Pass"` |
| 4 | Confirm approval and receive delivery into stock (`PurchaseOrderCard`) | **Passed** | `"Yes Pass"` |
| 5 | Query supplier damaged-goods claim policy with exact citation and abstain on unknown rule (`search_supplier_policy`) | **Passed** | `"Pass"` |
