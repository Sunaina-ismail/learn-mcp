Live MCP URL: https://learn-mcp-step-12.sunaina-ismail.workers.dev/mcp

## Step 12: Background Work with Queues

### Architecture Implemented
- **Cloudflare Queues:**
  - Producer binding `ORDER_IMPORTS_QUEUE` -> `learn-mcp-step-12-order-imports`
  - Main consumer: `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`)
  - Dead-letter consumer: `learn-mcp-step-12-order-imports-dlq` (`max_retries: 0`) so messages that exhaust retries finalize `order_import_rows` as `failed` with a clear reason and allow `get_import_status` to finish cleanly.
- **Neon Postgres Schema (`db/migrations/0010_order_imports.sql`):**
  - `public.order_imports` & `public.order_import_rows` with Forced RLS (`USING`/`WITH CHECK` on `app.tenant_id`), `stockroom_app` CRUD grants, and `REVOKE TRUNCATE`.
  - Partial unique index `orders_import_idempotency_idx` on `public.orders (org_id, import_id, import_row_num)` so duplicate at-least-once deliveries or concurrent retries never create duplicate orders.
- **MCP Tools (`bulk_import_orders`, `get_import_status`):**
  - `bulk_import_orders`: enforces `UserState` per-user write rate limit (`20/min`), validates CSV header (`customerId,orderDate,status,productId,quantity`) and bounded size (`<= 500` rows, `<= 64 KiB`), records pending rows in Neon, splits into 50-row batches wrapped in `createTenantEnvelope(tenant)`, enqueues to `ORDER_IMPORTS_QUEUE`, and returns `importId` immediately.
  - `queue()` consumer: re-verifies live D1 membership & allowed role (`owner`/`admin`/`member`) before touching business data (refuses remaining batches immediately if the user was removed or demoted mid-import), writes valid rows idempotently via `routeForTenant`, acks permanent row validation errors without retry, and retries only transient DB/infra failures.
  - `get_import_status`: returns bounded row progress (`doneRows`, `failedRows`, `refusedRows`, `pendingRows`, sampled failure reasons, and `finished`) strictly scoped to the signed-in user and company.

### Evolving to MCP File Uploads (`experimental-ext-file-uploads`) + R2
Right now, `bulk_import_orders` accepts bounded inline CSV text (`<= 64 KiB` / `<= 500` rows) because passing multi-megabyte CSVs directly inside tool arguments wastes LLM context tokens and hits Worker memory/RPC limits. When MCP clients ship support for the experimental [MCP File Uploads extension (`experimental-ext-file-uploads`)](https://github.com/modelcontextprotocol/experimental-ext-file-uploads), the flow evolves cleanly without changing the queue architecture:
1. An upload-init tool validates company authorization & file limits, then issues a tenant-prefixed R2 key `org:<orgId>:imports/<importId>.csv` via a short-lived pre-signed upload URL.
2. The client uploads the multi-megabyte CSV straight to R2 out-of-band (never entering LLM context).
3. `bulk_import_orders` takes `{ r2Key }` (strictly verified to begin with `org:<tenant.orgId>:`), streams/chunks the CSV rows into 50-row messages on `ORDER_IMPORTS_QUEUE` with `createTenantEnvelope(tenant)`, and the exact same idempotent queue + DLQ pipeline processes every row asynchronously.

### Inspecting the Queue & DLQ in Cloudflare Dashboard
1. Open **Cloudflare Dashboard -> Compute & AI -> Workers & Pages -> `learn-mcp-step-12`** (or **Storage & Databases -> Queues**).
2. Select **`learn-mcp-step-12-order-imports`** to view **Metrics** (backlog depth, messages produced/consumed per second, retry rate) and connected producer/consumer triggers.
3. Select **`learn-mcp-step-12-order-imports-dlq`** under **Queues** to verify exhausted messages land in the dead-letter queue and are processed by the DLQ consumer (instead of sitting unresolved for 24h on Free / 4 days on Paid plans).
4. Under **`learn-mcp-step-12` -> Observability / Logs**, live `queue()` invocations show batch sizes, retries, refusal reasons, and acks per `importId`.

### Verification Results
- `npm run db:migrate:all` applied `0010_order_imports.sql` to both `neondb` and `stockroom_enterprise` on Neon branch `step-12`.
- `npm run db:verify-rls` passed (`PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed`) covering `public.order_imports` and `public.order_import_rows`.
- `tsc --noEmit`, `tsc -p widgets/tsconfig.json --noEmit`, and Vitest (`test/index.test.ts` + `tests/tenancy/isolation.test.ts`, 8/8 tests) passed, covering CSV bounds, 50-row batching, idempotent re-delivery, transient retries + DLQ finalization, cross-company isolation, forged envelopes, and runtime D1 member revocation mid-import.
- Deployed `learn-mcp-step-12` (`df7c43c3-7027-4244-bece-3932575ff965`) with Hyperdrive `efbdce92960b44d7b25a07e4dfcb93ec` (caching disabled).

### Live Client Test Results (2026-12-02)
- **Claude (`claude.ai` -> `https://learn-mcp-step-12.sunaina-ismail.workers.dev/mcp`):**
  - Queued 4-row CSV via `bulk_import_orders` (`importId`: `imp_c69894b234cb4b`, `1` batch) with 2 valid rows + `cust_does_not_exist` + invalid calendar date `2026-02-30` (`claude.png`).
  - Verified live Cloudflare Queue execution via `get_import_status`: `status = completed_with_errors`, `finished = true`, `doneRows = 2`, `failedRows = 2` (`Row 3: "Customer not found."`, `Row 4: "Invalid calendar date \"2026-02-30\"."`), `refused = 0`, `pending = 0` (`claude-2.png`).
- **ChatGPT (`chatgpt.com` -> `https://learn-mcp-step-12.sunaina-ismail.workers.dev/mcp`):**
  - Queued 4-row CSV via `bulk_import_orders` (`importId`: `imp_82e8223fa93447`, `status = queued`, `1` batch of `50`) and rendered initial confirmation (`chatgpt-2.png`, `chatgpt-3.png`).
  - Verified queue completion via `get_import_status`: `status = completed_with_errors`, `finished = true`, `2` succeeded, `2` failed (`Row 3: "Customer not found."`, `Row 4: "Invalid calendar date 2026-02-30."`), `0` pending, `0` refused (`chatgpt.png`).

---

### Dedicated Auth & Cache Bindings
- **D1 (`DB`):** `learn-mcp-step-12-auth` (`00129093-dc50-4eba-91a8-3617f1e053cc`)
- **KV (`TENANT_KV`):** `learn-mcp-step-12-kv` (`82531460cfab407393a118017e833dbd`)

---

## Reflection

- **Learned:** Cloudflare Queues lets a tool reply right away with an `importId` while a background consumer processes batches idempotently using `(org_id, import_id, import_row_num)`, handles retries with a DLQ consumer, and re-checks live D1 membership before writing any batch.
- **Hard:** Separating permanent row validation errors (ack and record failure) from transient database errors (retry and let the DLQ finalize the row status if retries run out) so imports never stay stuck in pending.
- **Next on my own:** Next I will build multi-step Cloudflare Workflows in Step 13 for ordered jobs that wait for human approval or external steps.

