Live MCP URL (Production): `https://learn-mcp-step-21.sunaina-capstone.workers.dev/mcp`
Staging MCP URL: `https://learn-mcp-step-21-staging.sunaina-capstone.workers.dev/mcp`

# Step 21 Capstone — Stockroom Inventory (`learn-mcp-step-21`)

## Videos (Required Deliverables)
- **3-Minute Demo Video Link:** https://www.loom.com/share/9e78b066a43f4643b8f2ee634d62bcd2 (`2m 45s`, public Loom)
- **Project Defence Video Link (up to 10 min):** _Not recorded yet._

---

## 1. Architecture Overview

```mermaid
flowchart LR
  C["Claude / ChatGPT Client"] -->|"OAuth 2.1 + PKCE + /mcp"| W["Cloudflare Worker (learn-mcp-step-21)"]
  W -->|"Session / Org / Role Check"| D1[("Cloudflare D1 Auth DB")]
  W -->|"PO Drafts & Rate Limits"| DO["UserState Durable Object (org:user)"]
  W -->|"High-Value POs"| WF["PurchaseOrderApprovalWorkflow"]
  W -->|"CSV Import Batches"| Q["INVENTORY_IMPORTS_QUEUE + DLQ"]
  W -->|"Embeddings (bge-m3)"| AI["Workers AI"]
  W -->|"Hyperdrive (stockroom_app NOBYPASSRLS)"| PG[("Neon Postgres 3NF + pgvector + Forced RLS")]
  WF -->|"Re-checks D1 & Updates PO"| PG
  Q -->|"Re-checks D1 & Inserts Stock/Catalog"| PG
```

---

## 2. Core & Chosen Extras (Judgment & Cost Analysis)

All **Core** rows are implemented with zero sales-server bloat: multi-tenant Better Auth (`inventory:read`, `inventory:write`, `org:admin`), 3NF Postgres schema (`suppliers`, `products`, append-only `stock_movements` ledger, `purchase_orders`, `purchase_order_lines`, `audit_logs`) with Forced RLS & `stockroom_app` (`NOBYPASSRLS`, `NOINHERIT`), 4 intent-driven MCP App widgets (`StockTable`, `ReorderForm`, `PurchaseOrderCard`, `InventoryDashboard`), sealed `requestState` confirmations, staging + production deploys, CI/CD, and tests.

### Focused 4 Extras Added (Each Backed by Client Need)

| Extra (Step) | Client Need | Why Simpler Isn't Enough | Running Cost / Month | Fallback |
| --- | --- | --- | --- | --- |
| **Durable Objects — `UserState` (11)** | Multi-turn Purchase Order draft building across messages + per-user rate limits | Worker memory is ephemeral across requests and KV is eventually consistent, which risks losing draft line items | Included in Workers Free/Paid base ($0 incremental at shop scale) | Complete one-shot orders work directly via `create_purchase_order` or `ReorderForm` |
| **Workflows — `PurchaseOrderApprovalWorkflow` (13)** | High-value POs (`>$500`) pause for manager sign-off and track overdue delivery reminders | Holding one MCP tool call open times out after seconds | Included in Workflows free tier (`$0` at <10k PO runs/mo) | `approve_purchase_order` & `receive_po_delivery` also apply verified Postgres state transitions directly |
| **Queues + DLQ — `INVENTORY_IMPORTS_QUEUE` (12)** | Bulk CSV upload of supplier price lists / stock counts with per-row error logging | Synchronous multi-hundred-row SQL inserts inside one tool call hit timeout/lock limits | Included free within 1M queue ops/mo | Single SKUs can still be added via `create_product` or `record_stock_movement` |
| **Search by Meaning — `pgvector` + `bge-m3` (8)** | Staff query supplier return, damage-claim, and delivery SLA rules by meaning with citations | Exact keyword `LIKE` misses paraphrases ("leaking oil tins" vs "damaged containers") | `$0` on Workers AI free neuron allocation + Neon 0.5 GiB | Exact rule lookup or manager check on abstention |

### Extras Deliberately Left Out (1 Line Each)
- **Company SSO (4):** Small local retailers/distributors sign in with email + password rather than maintaining SAML/OIDC identity providers.
- **Enterprise Dedicated DB (7):** Single/small distributor clients use shared Forced-RLS tables cleanly without paying for per-tenant isolated Neon databases.
- **Workers KV (2–4, 7):** Live stock levels and approval thresholds change frequently; querying Neon via Hyperdrive guarantees strongly consistent counts.
- **Resources & Prompts (3):** Dedicated tools + interactive React widgets (`StockTable`, `ReorderForm`, `PurchaseOrderCard`, `InventoryDashboard`) already guide every workflow directly.
- **Skills over MCP (10):** Inventory approval rules are enforced deterministically in SQL/Workflows rather than relying on optional client skill loading.
- **MCP Tasks (14):** Long-running PO approvals are already durable via Cloudflare Workflows and inspectable via `get_purchase_order` across both Claude and ChatGPT.
- **MCP Events (15):** Managers monitor pending approvals and low-stock alerts via `InventoryDashboard` rather than configuring webhook endpoints.
- **Self-Serve Billing (20):** Bespoke rollout to a single shop/distributor is billed cleanly via a monthly invoice rather than Stripe self-serve SaaS plans.
- **Public Directory Listing (20):** Deployed privately as an internal store Custom Connector rather than a public marketplace listing.

---

## 3. Infrastructure Costs & Pricing Model

- **Estimated Running Costs per Store:**
  - **Cloudflare Workers + D1 + DO + Queues + Workflows + Workers AI:** `$0` on Free tier for small-shop volume (`<100k` req/day) or **~$5/mo** on Workers Paid shared across multiple stores (**~$0.50–$1.50/store**).
  - **Neon Postgres:** `$0` on Neon Free tier (`0.5 GiB`, 100 CU-hrs) or **~$19/mo** Launch shared across stores (**~$2–$4/store**).
  - **Total COGS:** **~$3–$6 / month per client store**.
- **Recommended Monthly Price:** **$29/month (or PKR 8,000/month)** invoiced monthly (healthy ~80% gross margin while saving hours of manual register/Excel reconciliation).

---

## 4. Required Reading Reflection (*Sell the Work, Not the Software*)
After reading *Sell the work, not the software* and the following three pages: I would first sell a **Weekly Low-Stock Audit & Automated Supplier Reorder Service** to **independent grocery/kiryana wholesalers and small distributors** who currently lose margin to stock-outs and manual register counts. Instead of pitching "an MCP server", I would charge per measurable outcome: **PKR 12,000 one-time catalog & supplier onboarding + PKR 8,000/month** for weekly low-stock triage, ready-to-approve purchase orders, and delivery reconciliation.

---

## 5. Setup Steps for a New Client & Known Limits
1. Provision isolated D1, Neon branch, and `stockroom_app` (`NOBYPASSRLS`, `NOINHERIT`) via `npm run role:create` -> `npm run db:migrate`.
2. Deploy staging (`npm run deploy:staging`) and production (`npm run deploy:prod`) with `wrangler secret put BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`.
3. Client signs up at `/login` (starter catalog initializes automatically or load client CSV via `bulk_import_inventory`) and connects `/mcp` in **claude.ai**, **Claude Desktop**, or **ChatGPT**.
4. **Known Limits & Fallbacks:** Max 500 CSV rows / 64 KiB per `bulk_import_inventory` call (split larger sheets); Clients without elicitation automatically use the HMAC-sealed two-call confirmation fallback (`confirmationToken` + `confirmText`).

---

## 6. Three-Minute Demo Script
- **0:00–0:45 (Problem & Live Dashboard):** Open `get_inventory_dashboard` in Claude/ChatGPT -> show live stock valuation (`$`), low-stock alert count, and pending PO queue.
- **0:45–1:45 (Ledger & Reorder):** Call `list_stock` -> toggle `Below Reorder` -> trigger a `-1` stock movement -> open `ReorderForm` via `open_reorder_form` to submit a PO `>$500` (`pending_approval` Workflow starts).
- **1:45–2:30 (Guardrails & Receipt):** Call `approve_purchase_order` (showing sealed confirmation gate) -> `receive_po_delivery` (showing immutable `stock_movements` ledger update) -> query `search_supplier_policy` for damaged oil tins (`(returns-and-damage.md:3)`).
- **2:30–3:00 (Handover & ROI):** Summarize Forced RLS isolation, Staging/Prod CI/CD, and PKR 8,000/mo pricing.

---

## 7. Verification & Evaluation Results
- **Automated Checks (Verified locally & in Staging/Prod):**
  - `npm run check:arch` -> `6/6` boundary rules PASS.
  - `npm run typecheck` -> `4` single-file React widgets (`StockTable`, `ReorderForm`, `PurchaseOrderCard`, `InventoryDashboard`) + `wrangler types` + `tsc` PASS (`0` errors).
  - `npx vitest run --no-file-parallelism` -> `12/12` test files, `75/75` tests PASS (`0` skipped):
    - **Real PostgreSQL + `pgvector` + Forced RLS suite (`tests/postgres/*.test.ts` — 10 tests across 3 files):** runs against live PostgreSQL (`DATABASE_URL` + `APP_DATABASE_URL` in CI `verify-postgres-rls` / local PG16) and PGlite + `pgvector` offline as `stockroom_app` (`NOBYPASSRLS`, `NOINHERIT`), proving all 12 Forced-RLS tables, composite cross-org FK denial (`23503`), immutable `stock_movements`/`audit_logs` (`42501`), full inventory & PO lifecycle, `pgvector` semantic citations & abstention, supplier/PO prompt-injection sanitization, audit/import isolation, and a manifest check covering all 28 registered tools.
    - **Worker / Durable Object / Workflow / Auth / Unit suite (`test/index.test.ts` + `tests/{security,tenancy,unit}/*.test.ts` — 65 tests across 9 files):** verifies OAuth JWT/audience checks, D1 live role revocation, `UserState` DO drafts & rate limits, `PurchaseOrderApprovalWorkflow` authority/timeout/error guards, HMAC sealed confirmations, CSV parser limits, and 4 single-file React widgets.
  - `npm run eval:retrieval` -> `6/6` PASS (`5` exact `(doc:line)` citations, `1` abstention).
  - `npm run evals` -> `25/25` prompt-to-server-tool alignment PASS (`evals/prompts.json`) with Anthropic Messages API MCP connector support.
  - `npm run db:verify-rls` -> PASS on Production & Staging Neon branches AND automated in CI (`.github/workflows/step-21-ci.yml` `verify-postgres-rls` job running `role:create -> db:migrate -> db:seed -> embed -> db:verify-rls -> npx vitest run --project postgres --no-file-parallelism` on `pgvector/pgvector:pg16`).
  - **Live Endpoints (verified `2026-12-14`):** Staging `PRM=200 / MCP=401` (`6c864d3a`), Production `PRM=200 / MCP=401 / OAuth AS=200` (`70823ded`).
- **25-Prompt Live Client Evals (`claude.ai`, `ChatGPT`):**
  - **25 / 25 Prompts Verified Live** (`P01–P25`, recorded honestly in [`evals/results.md`](./evals/results.md)) across **16 Distinct Live Screenshots** (`claude.png` – `claude-8.png`, `chatgpt.png` – `chatgpt-8.png`, verified `16/16` unique SHA-256 hashes):
    - Widgets: `InventoryDashboard` (`claude.png`, `chatgpt.png`), `StockTable` (`claude-2.png`, `chatgpt-2.png`), `ReorderForm` (`claude-3.png`, `chatgpt-3.png`), sealed confirmation & `PurchaseOrderCard` (`claude-4.png`, `claude-5.png`, `chatgpt-4.png`, `claude-7.png`, `chatgpt-7.png`).
    - Core/Extra flows: `stock_movements` sales & negative-stock block, `pgvector` `returns-and-damage.md:3` citation & `0.4949 < 0.55` abstention (`claude-6.png`, `chatgpt-5.png`, `chatgpt-6.png`), cross-client `UserState` DO draft persistence/clear, admin catalog/settings `$500 -> $750` (`sup_769da7c4aae0`, `prod_f0aa75c9041d`), Queue CSV imports (`imp_66daf8b4cdb84f`, `imp_33a4f31081b64f`), and `audit_logs` (`claude-8.png`, `chatgpt-8.png`).

Practice: 1 B, 2 C, 3 A, 4 D, 5 A, 6 B, 7 C, 8 D, 9 D, 10 A, 11 B, 12 A, 13 D, 14 C, 15 B (15/15)

---

## Reflection
- **Learned:** Building Stockroom Inventory from scratch on top of an append-only `stock_movements` ledger and choosing only client-justified extras produces a much cleaner, safer product than bolting inventory onto a sales demo.
- **Hard:** Switching `setup-connector-role.ts` and `migrate.ts` from `@neondatabase/serverless` WebSockets to standard TCP `pg` so both cold-starting Neon branches and fresh local Postgres 16 test runs succeed reliably, while isolating Step 21 into dedicated Cloudflare & Neon accounts.
- **Next on my own:** Record the remaining milestone defence walkthroughs and complete Steps 22–24 exam readiness practice on my own.
