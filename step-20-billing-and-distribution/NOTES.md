Live MCP Endpoint: https://learn-mcp-step-20.sunaina-stockroom-mcp.workers.dev/mcp
Done when: Every tool meters monthly company usage atomically per orgId, Stripe test-mode Checkout + verified webhooks govern upgrades, all billing/isolation checks pass, and Claude & ChatGPT live tests pass.

# Step 20 — Billing, Quotas & Directory Distribution

## Dedicated Step 20 Resources (Isolated)

- **Worker:** `learn-mcp-step-20` (`https://learn-mcp-step-20.sunaina-stockroom-mcp.workers.dev`) — Version `3cf20f95-27bd-4b51-8061-502b7dd9421c`
- **D1 Auth DB:** `learn-mcp-step-20-auth` (`cdd9d73c-e666-4520-810b-baf298fbcdee`)
- **KV Namespace:** `learn-mcp-step-20-tenant-kv` (`e83a417374a64bc786182915ce42d26e`)
- **Durable Objects:** `USER_STATE` (`UserState`, v1), `COMPANY_USAGE` (`CompanyUsage`, v2)
- **Queues:** `learn-mcp-step-20-order-imports` (+ `-dlq`), `learn-mcp-step-20-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-20-sales-report` (`GenerateSalesReportWorkflow`)
- **Hyperdrives (`caching: disabled`):** `321c1f207e7e496f816722bde66f4850` (`neondb`), `ddee815ba98d49a786530f544adca34f` (`stockroom_enterprise`)
- **Neon Branch:** `step-20` (branched from `step-19`)
- **Stripe Sandbox (Test Mode Only):** Pro (`$29/mo`, `price_1UjyqvJuRrQPAO2TEuCgSnw5`), Team (`$99/mo`, `price_1UjyqwJuRrQPAO2TOKn6eB7I`), Webhook `we_1UjysOJuRrQPAO2TqUUy9xVq` -> `/webhooks/stripe`

## What Was Built

1. **Plan Tiers & Atomic Company Metering (`src/billing.ts`, `src/user-state.ts`, `db/migrations/0015_billing_and_usage.sql`, `db/migrations/0016_billing_lifecycle_hardening.sql`)**
   - Added `Free` (`100 units/mo`), `Pro` (`$29/mo`, `1,000 units/mo`), and `Team` (`$99/mo`, `10,000 units/mo`) tiers in `public.tenants` alongside `CompanyUsage` Durable Object keyed strictly by `org:<orgId>` (failing closed on invalid `limit`, `cost`, or `YYYY-MM` period).
   - Checked plan & atomic monthly quota at the start of every metered tool (`1` unit regular calls, `5` units bulk import / 12-month reports, `10` units multi-year reports), with unified pre-execution sealed `requestState` / form elicitation confirmation (`enforceReportConfirmationAndQuota`) for all year-long (`>= 12` month) reports across both `generate_sales_report` and `start_sales_report` stating exact unit cost and monthly limit percentage.
2. **Stripe Test-Mode Checkout & Hardened Webhook (`src/billing.ts`, `src/db.ts`, `src/router.ts`, `src/index.ts`)**
   - Admin/owner-only `upgrade_plan` validates allowed redirect origins (`resolveTrustedBillingOrigin`), sends `Idempotency-Key` headers to Stripe Checkout, records `session_id -> org_id` under Forced RLS (`stripe_checkout_sessions`, `stripe_session_lookup`), and directs users outside chat via `inputRequired.elicitUrl` (with plain link fallback).
   - `POST /webhooks/stripe` enforces a `256 KiB` body cap (`413`), verifies `Stripe-Signature` HMAC-SHA256 via Web Crypto, validates event envelopes with Zod (`400` on malformed JSON), resolves `org_id` exclusively from `lookupOrgByStripeKey` (never Stripe metadata), returns `503 Retry-After: 5` on out-of-order unmapped subscription events, checks active `stripe_subscription_id` ownership so old cancellations never downgrade newer subscriptions, verifies `payment_status === 'paid' | 'no_payment_required'`, enforces a strict `active | trialing` paid-status allowlist (`past_due`/`incomplete`/`unpaid`/`paused` downgrade to `free`), deduplicates via `stripe_webhook_events`, protects same-second transitions, and runs mid-flight cancellation checks in `src/imports.ts` and `src/workflows.ts`.
3. **PlanUsage Widget & Distribution Readiness (`widgets/plan-usage/`, `DISTRIBUTION.md`)**
   - Added `get_my_plan` + `ui://stockroom/plan-usage.html` (`PlanUsage` widget) with no embedded payment form.
   - Completed Claude Connectors & OpenAI ChatGPT directory checklists, privacy/terms drafts, reviewer sandbox plan, and `LISTING_MODE=chatgpt_directory` compliance switch in `DISTRIBUTION.md`.

## Verification Summary

- `npm run db:setup-role`, `npm run db:migrate:all`, `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`
- `bash scripts/check-architecture.sh` -> All 6 architecture boundary checks passed (`Rule A1a`–`A5`).
- `npm run typecheck` -> Exit code `0` (`7` self-contained widgets built including `plan-usage.html`, skills bundled, `wrangler types`, `tsc`).
- `npx vitest run --no-file-parallelism` -> `4 passed (4)` test files, `17 passed (17)` tests, `0` errors (covering all 6 Step 20 billing/attack scenarios plus 2nd-AI-review regressions: `past_due`/`unpaid` checkout protection, old-subscription replacement safety, `503` retry on out-of-order events, `413`/`400` webhook bounds, untrusted origin rejection, DO input validation, `12`-month report confirmation on both entry points, and enterprise vs shared billing isolation).
- Live probes & E2E verification (`claude.ai` + `ChatGPT` + Stripe Sandbox `4242...`):
  - Hit shared company `100 / 100` Free limit across ChatGPT + Claude (`429 Quota Exceeded` — `chatgpt-limit.png`, `claude-limit.png`).
  - Completed Stripe Sandbox Checkout with test card `4242 4242 4242 4242`, received signed webhook, and verified `Pro Plan` (`100 / 1000`, `900 remaining`) via `get_my_plan` in both **Claude** (`claude.png`) and **ChatGPT** (`chatgpt.png`).

---

## Reflection

- **Learned:** Authoritative billing state belongs strictly on the server—Stripe Checkout sessions must bind server-side to the authenticated company, webhook handlers must verify signatures and ignore client metadata via narrow Forced-RLS lookups, and concurrent usage caps require a per-company Durable Object (`org:<orgId>`).
- **Hard:** Adapting `@modelcontextprotocol/server` v2.4.0 URL-mode elicitation (`inputRequired.elicitUrl` instead of form-mode `elicit`) and balancing the Free tier monthly quota (`100 units/mo`) so multi-step cross-tenant integration tests wouldn't exhaust quota prematurely before dedicated billing attack tests ran.
- **Next on my own:** In Step 21, I will apply everything built across Steps 01–20 to design and deliver the Capstone Stockroom Inventory MCP App tailored to real client workflows and acceptance criteria.
