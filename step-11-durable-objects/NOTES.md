Live MCP URL: `https://learn-mcp-step-11.sunaina-ismail.workers.dev/mcp`

# Step 11 — Per-User State with Durable Objects (`learn-mcp-step-11`)

- **Neon Branch:** `step-11` (branched from `step-10`)
- **Durable Object Binding:** `USER_STATE` -> class [`UserState`](src/user-state.ts) (`new_sqlite_classes` migration `v1`)
- **Hyperdrive Bindings:**
  - `HYPERDRIVE` (`learn-mcp-step-11`): `870249b40ff24b9695b4599f654bccae` (points to `step-11` `neondb`)
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-10-enterprise`): `ced33038bbd74bcca1020888834d352f` *(reused because the Cloudflare account reached the 10-Hyperdrive-config limit `[code: 2019]`; shares identical Postgres schema)*

---

## 1. Architecture Summary

1. **Stateless `/mcp` Handler + Stateful `UserState` Durable Object**
   - `/mcp` stays stateless via `@modelcontextprotocol/server`'s `createMcpHandler` ([`src/index.ts`](src/index.ts)) — no long-lived MCP transport session (`McpAgent`) is required in memory.
   - Instead, short-lived per-user strongly consistent state lives inside `UserState` Durable Objects behind the verified Step 07 OAuth `TenantContext`.
   - Object instances are addressed exclusively via [`getUserStateObjectName`](src/user-state.ts) -> `tenantObjectName(tenant, "user", tenant.userId)` = `org:<orgId>:user:<userId>`, never from tool input. Two users sharing the same `userId` in different companies always map to distinct Durable Objects.

2. **Multi-Turn Draft Order Flow (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`)**
   - [`add_to_draft`](src/index.ts): Saves/merges `customerId`, `orderDate`, `status`, and `items` (accumulating quantities per `productId`) across multiple chat messages and refreshes a 24-hour inactivity alarm.
   - [`view_draft`](src/index.ts): Read-only (`readOnlyHint: true`) inspection of the current draft and scheduled alarm timestamp.
   - [`clear_draft`](src/index.ts): Destructive reset (`destructiveHint: true`, `idempotentHint: true`) that removes the draft and cancels its cleanup alarm.
   - [`submit_draft`](src/index.ts): Validates the draft in `UserState`, writes the order atomically to Neon via [`createOrder`](src/sales.ts) (`forTenant` + Forced RLS), and clears the draft **only after** Neon confirms the order is saved (preserving the draft on error so the user can retry).

3. **Per-User Sliding-Window Rate Limit (20 Write Calls / Minute)**
   - [`UserState.checkAndConsumeWriteRateLimit`](src/user-state.ts) maintains a 60-second sliding window of timestamps in strongly consistent DO storage (`WRITE_RATE_LIMIT_MAX = 20`, `WRITE_RATE_LIMIT_WINDOW_MS = 60_000`).
   - Enforced at the start of every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`).
   - When exceeded, returns a clear recoverable `429 Too Many Requests` error stating `used/20`, `retryAfterSeconds`, and the UTC `resetAtIso` timestamp. Read-only tools (such as `view_draft`) remain unaffected.

4. **Automatic 24-Hour Stale Draft Cleanup Alarm**
   - Every `addToDraft` write sets/resets a Cloudflare DO alarm at `now + 24 hours` (`DRAFT_IDLE_TTL_MS`).
   - When no requests arrive for 24 hours, the hibernated/idle Durable Object wakes once to run [`UserState.alarm()`](src/user-state.ts), deletes the stale draft, and returns to idle with zero ongoing compute cost.

---

## 2. Verification Results

- **`npm run typecheck`** (`build:widgets` + `build:skills` + `wrangler types` + `tsc`): **PASS** (`exit code 0`).
- **Vitest (`node node_modules/vitest/vitest.mjs run --no-file-parallelism`)**: **PASS** (`2` test files, `7` tests):
  - [`test/index.test.ts`](test/index.test.ts): verified `add_to_draft` accumulation across turns, draft preservation when `submit_draft` fails validation/DB checks, draft cleanup only after `createOrder` succeeds, `runDurableObjectAlarm` purging stale drafts, and exact `20/min` rate limit blocking the 21st write while keeping `view_draft` working.
  - [`tests/tenancy/isolation.test.ts`](tests/tenancy/isolation.test.ts): verified identical `userId` values in Company A vs Company B (`org:<orgA>:user:usr_shared_identity` vs `org:<orgB>:user:usr_shared_identity`) have separate DOs, separate drafts, and independent rate-limit counters, plus cross-tenant `/mcp` draft isolation.
- **`npm run db:verify-rls`** against Neon branch `step-11` (`stockroom_app`): **PASS**.
- **Cloudflare Dashboard Location for Durable Objects:** Workers & Pages -> `learn-mcp-step-11` -> **Bindings** (and **Durable Objects -> `UserState` -> Metrics / Data Explorer**) to inspect live DO instances keyed as `org:<orgId>:user:<userId>`.

---

## 3. Live Client Test Results (2026-12-02)

- **Claude (`claude.ai` -> `https://learn-mcp-step-11.sunaina-ismail.workers.dev/mcp`):**
  - Built multi-turn draft order for `Karachi Foods` across separate messages (`add_to_draft` 2× `Sunflower Oil 1L` -> `add_to_draft` 3× `Basmati Rice 5kg` + `paid` -> `view_draft`), submitted atomically to Neon via `submit_draft` (`ord_8dcfbb37ca82`, `$57.00`), and verified `view_draft` cleared (`claude.png` .. `claude-3.png`).
  - Verified live `429 Too Many Requests` (`20/20 write-tool calls used in the last 60 seconds`) rate-limit error inside Claude (`claude-4.png`).
- **ChatGPT (`chatgpt.com` -> `https://learn-mcp-step-11.sunaina-ismail.workers.dev/mcp`):**
  - Built multi-turn draft order across turns, inspected via `view_draft` (`empty = false`, ~24h alarm window), submitted atomically via `submit_draft` (`ord_bdbb9ee3af10`, `$57.00`), and verified `view_draft` returned `empty = true`, `draft = null`, `alarmTimestamp = null` (`chatgpt.png` .. `chatgpt-6.png`).
  - Verified live `429 Too Many Requests` (`20/20 write-tool calls used in the last 60 seconds`) rate-limit error inside ChatGPT (`chatgpt-7.png`).

---

## 4. Dedicated Auth & Cache Bindings

- **D1 (`DB`):** `learn-mcp-step-11-auth` (`74987b52-93d9-4918-b4ca-5e25aae2d249`)
- **KV (`TENANT_KV`):** `learn-mcp-step-11-kv` (`8b582aa0e4bb4fb8a13876fc4f7a8967`)

---

## Reflection

- **Learned:** Durable Objects give each signed-in user strongly consistent storage (`org:<orgId>:user:<userId>`) for multi-turn draft orders, exact 20/min write rate limits, and 24-hour cleanup alarms while keeping `/mcp` stateless and keeping real business orders in Neon.
- **Hard:** Making sure `submit_draft` only clears the draft after Neon confirms the order was saved, and testing simultaneous rate-limit calls plus 24-hour alarms cleanly inside Vitest.
- **Next on my own:** Next I will add Cloudflare Queues in Step 12 to offload slow background work and keep the same tenant envelope and runtime authority checks on async jobs.

