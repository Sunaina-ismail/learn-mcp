Live MCP Endpoint: https://learn-mcp-step-15.sunaina-ismail-mcp.workers.dev/mcp

# Step 15 — MCP Events (`io.modelcontextprotocol/events`, SEP-3415)

## What Was Built

1. **Transactional Event Outbox (`db/migrations/0013_event_outbox.sql`)**
   - Added `public.event_outbox` with a strictly monotonic `seq BIGSERIAL NOT NULL UNIQUE` cursor so `events/poll` never skips or duplicates events created within the same millisecond.
   - Enforced `FORCE ROW LEVEL SECURITY`, granted `USAGE, SELECT` on `public.event_outbox_seq_seq` to `stockroom_app`, and revoked `TRUNCATE`.
   - Updated `db/verify-rls-matrix.ts` to test `public.event_outbox` across the full cross-tenant RLS matrix and `TRUNCATE` denial checks.

2. **Atomic Event Emission (`src/sales.ts`)**
   - Updated `createOrder` so every newly inserted order atomically writes an `order.created` event into `public.event_outbox` inside the same Postgres transaction.
   - Evaluates `public.company_settings` (`sales_threshold_cents`, `currency`) and cumulative monthly non-cancelled revenue to emit `sales.threshold_reached` once per `(month, thresholdUsd)`.
   - Order creation in both `create_order` and `submit_draft` (`src/index.ts`) enqueues emitted outbox IDs onto `EVENTS_QUEUE` (`learn-mcp-step-15-events`).

3. **SEP-3415 Protocol Handlers & Webhook Delivery (`src/events.ts`, `src/user-state.ts`)**
   - Server capability advertisement for `io.modelcontextprotocol/events` and registration of:
     - `events/list` — lists available event definitions (`order.created`, `sales.threshold_reached`) and their payload schemas.
     - `events/poll` — monotonic `seq`-based cursor pagination returning `maxAgeMs` and `truncated`.
     - `events/subscribe` — enforces HTTPS-only webhook URLs with private-IP SSRF checks and completes the verification challenge handshake before activating a subscription.
     - `events/unsubscribe` — removes an active subscription in the caller's `UserState` Durable Object.
   - Webhook HTTP delivery (`deliverWebhookHttp`) signs payloads using Standard Webhooks `v1,<base64>` HMAC-SHA256 headers and sets `redirect: "manual"` to prevent redirect-based SSRF bypasses.
   - Queue consumer (`handleEventsQueueBatch`) re-checks live D1 organization membership, emitter role demotion, and subscriber revocation at delivery time, emitting `{ type: "terminated" }` if a subscriber's access was revoked.
   - **Per-user DO vs Per-company DO trade-off:** Subscriptions (`UserEventSubscription`, serialized via `canonicalArgs: string` to satisfy Cloudflare `Rpc.Serializable`) live in each user's per-user `UserState` Durable Object because webhook endpoints and notification preferences belong to the individual caller and remain bound to their identity, while shared business events reside in tenant-isolated Postgres `public.event_outbox`. This keeps webhook secrets and subscriptions cleanly scoped to the subscriber and simplifies per-user revocation.

4. **Interactive UI Fallback (`list_recent_events` + `widgets/events-feed/`)**
   - Added `list_recent_events` and the self-contained `EventsFeed` widget (`ui://stockroom/events-feed.html`), which deduplicates events by `eventId` and lets users launch `generate_sales_report` directly from threshold alerts even in clients that do not yet expose native `io.modelcontextprotocol/events` delivery.

## Client Support Matrix Status

Checked `https://modelcontextprotocol.io/extensions/client-matrix` (`2026-12-04`):
- `io.modelcontextprotocol/events` (SEP-3415, Beta): **Unlisted in Claude** and **Webhook-only (beta) in ChatGPT**.
- Because neither host client surfaces full native event polling in standard chat turns yet, `list_recent_events` + `EventsFeed` provides end-to-end visual verification in both Claude and ChatGPT alongside full SEP-3415 protocol support on the server.

## Dedicated Step 15 Resources (Isolated)

- **Worker:** `learn-mcp-step-15` (`https://learn-mcp-step-15.sunaina-ismail-mcp.workers.dev`)
- **D1:** `learn-mcp-step-15-auth` (`6e8e3b40-6123-4be0-a5ad-84b6aa65d0e2`)
- **KV:** `learn-mcp-step-15-tenant-kv` (`2222d22d9ca347cea7724da229324fd8`)
- **Queues:** `learn-mcp-step-15-order-imports` (+ `-dlq`), `learn-mcp-step-15-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-15-sales-report` (`GenerateSalesReportWorkflow`)
- **Hyperdrives:** `learn-mcp-step-15` (`bea22cfa39824c0d8292208648d9c696`), `learn-mcp-step-15-enterprise` (`6151081eea9e47f09818d1164722c1c9`)
- **Neon Branch:** `step-15` (branched from `step-14` in `stockroom-mcp-part2`, migrated via `0013_event_outbox.sql` on both `neondb` and `stockroom_enterprise`)
- **Compatibility Date:** Kept `2026-11-30` (matching the repository baseline for Step 15).

## Verification Summary

- `npm run db:migrate:all` -> Applied `0013_event_outbox.sql` on `[shared]` (`neondb`) and `[enterprise]` (`stockroom_enterprise`).
- `npm run db:setup-role` & `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`
- `npm run typecheck` (`build:widgets` + `build:skills` + `wrangler types` + `tsc -p widgets/tsconfig.json` + `tsc`) -> Exit code `0` (`events-feed.html` = `468.9 KiB`).
- `npx vitest run --no-file-parallelism` -> `2 passed (2)` test files, `11 passed (11)` tests (`test/index.test.ts`: 9 tests; `tests/tenancy/isolation.test.ts`: 2 tests).
- Live endpoints probed:
  - `GET /.well-known/oauth-protected-resource/mcp` -> `200`
  - `POST /mcp` (unauthenticated) -> `401`

---

## Project Defence Video

- _To be added after recording_

---

## Reflection

- **Learned:** Writing events to a transactional Postgres outbox (`public.event_outbox` with a monotonic `seq` cursor) inside the `createOrder` transaction and publishing through `EVENTS_QUEUE` keeps `create_order` fast while guaranteeing events are never sent for rolled-back orders or lost on slow webhooks.
- **Hard:** Enforcing webhook SSRF rules (`https` only, blocking private/loopback IPv4/IPv6 ranges, and `redirect: "manual"`) plus re-checking live D1 membership at delivery time so removed subscribers get terminated cleanly without receiving another company's events.
- **Next on my own:** Starting from Step 16, I will build and harden security guardrails (injection defenses, HMAC-sealed confirmations, and strict input/output boundaries) cleanly from scratch on top of this codebase.
