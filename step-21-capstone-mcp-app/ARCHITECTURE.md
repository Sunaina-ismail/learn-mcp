# Architecture Boundaries — Stockroom Inventory (Step 21)

Automated enforcement script: `scripts/check-architecture.sh` (`npm run check:arch`).

## Module Boundaries
- **`src/db.ts` (Rule A1a & A1b):** The ONLY module permitted to import `pg` or execute `SELECT set_config('app.tenant_id', ..., true)`.
- **`src/router.ts`:** Single entrypoint (`routeForTenant`) resolving Hyperdrive / `APP_DATABASE_URL` and wrapping every database call inside `forTenant()`.
- **`src/user-state.ts` (Rule A2):** The ONLY module permitted to call `.idFromName()`, deriving Durable Object names from `org:<orgId>:user:<userId>`.
- **`src/index.ts` (Rule A3 & A4):** Reads `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` from Worker `env` and registers MCP tools without exposing `orgId` or `userId` in tool input schemas.
- **`src/inventory.ts`:** Domain logic for suppliers, products, immutable `stock_movements`, `purchase_orders`, `purchase_order_lines`, and KPI aggregation.
- **`src/workflows.ts` & `src/imports.ts`:** Durable multi-step PO approvals (`PurchaseOrderApprovalWorkflow`) and async CSV bulk imports (`INVENTORY_IMPORTS_QUEUE` + DLQ), both re-verifying live D1 membership and role before executing.
- **`src/retrieval.ts` & `src/embeddings.ts`:** `pgvector` semantic search over `policy_passages` (`@cf/baai/bge-m3`, 1024 dimensions) with `(documentId:line)` citations or abstention.
- **`widgets/` (Rule A5):** Self-contained Vite single-file React apps (`StockTable`, `ReorderForm`, `PurchaseOrderCard`, `InventoryDashboard`) isolated from `pg`, `cloudflare:workers`, `better-auth`, and `src/`.
