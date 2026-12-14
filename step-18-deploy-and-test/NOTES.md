Live MCP Endpoint (Production): https://learn-mcp-step-18.sunaina-stockroom-mcp.workers.dev/mcp
Staging MCP Endpoint: https://learn-mcp-step-18-staging.sunaina-stockroom-mcp.workers.dev/mcp

# Step 18 — Production Deployment, Staging/Prod Isolation & Cross-Client Testing

## Project Defence Video (Milestone #5)

- **Defence Video Link:** _Not recorded yet (`claude.png` in claude.ai, `chatgpt.png` in ChatGPT, plus live staging & production endpoints verified)._

## Isolated Environments & Resources

| Resource | Staging (`--env staging`) | Production (default) |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` (`d2117245-1c9a-488d-9e71-0485bd728bd0`) | `learn-mcp-step-18` (`bfb442fa-c57a-47c1-a77b-0840b146dd8a`) |
| D1 Auth DB | `learn-mcp-step-18-staging-auth` (`fa5826dd-24f8-40a4-aaa3-7fffbd38db22`) | `learn-mcp-step-18-auth` (`4029e23d-4bc0-4305-b50d-56c847be1a76`) |
| KV Namespace | `learn-mcp-step-18-staging-tenant-kv` (`b1345655d3264a6db66eb9a8f2933be5`) | `learn-mcp-step-18-tenant-kv` (`cd8b669534ec43938c25ac298d888fe9`) |
| Queues | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`), `learn-mcp-step-18-staging-events` (+ `-dlq`) | `learn-mcp-step-18-order-imports` (+ `-dlq`), `learn-mcp-step-18-events` (+ `-dlq`) |
| Workflow | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Hyperdrives (`caching: disabled`) | `3e62ee9774b0468fb5585d7e28577fab`, `679742f6738842d98c533e6c189a6750` | `bf414dedd0a04d339832e9b7c759e3b0`, `28e055fb90cc471095f9416edd50b773` |
| Neon Branch | `step-18-staging` | `step-18` |
| Secrets | Isolated `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` | Isolated `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` |

## What Was Built

1. **Multi-Environment Wrangler Config & Deploy Scripts (`wrangler.jsonc`, `package.json`)**
   - Added explicit `env.staging` alongside top-level production with completely separate D1, KV, Queues, Workflow, Hyperdrive configs, and Wrangler secrets.
   - Added `deploy:staging`, `deploy:prod`, `rollback:staging`, and `rollback:prod` scripts.
2. **CI/CD Pipeline (`.github/workflows/step-18-ci.yml`)**
   - Runs architecture checks, widget/skill builds, `tsc`, and `vitest` (including `tests/tenancy/isolation.test.ts` and `tests/security/hardening.test.ts`) on every push/PR.
   - Deploys to `staging`, runs smoke probes + optional eval gate (`ANTHROPIC_API_KEY`), and gates `production` behind manual approval in the `production` GitHub Environment.
3. **Cross-Client Test Plan & Release Checklist (`CROSS-CLIENT-TEST-PLAN.md`, `RELEASE-CHECKLIST.md`)**
   - Documented versioning, gradual rollout (`wrangler versions upload` / `deploy`), rollback commands, and post-release Observability watchlist (`mcp_span`, `mcp_metric`, `mcp_audit`).

## Verification Summary & Practice Rollback

- `npm run db:setup-role`, `npm run db:migrate:all`, `npm run db:verify-rls` -> `PASS: Real Postgres RLS Data Matrix + 3 Planted Bugs + Lesson 19.10 checks passed.`
- `bash scripts/check-architecture.sh` -> All 6 architecture boundary checks passed.
- `npm run typecheck` -> Exit code `0`.
- `npx vitest run --no-file-parallelism` -> `3 passed (3)` files, `13 passed (13)` tests.
- Live probes: `Staging PRM:200 MCP:401 | Prod PRM:200 MCP:401`.
- **Practice Rollback (Staging):** Deployed version `dccd1272-a2ee-47ed-a2e7-f9bca6731f63` to `learn-mcp-step-18-staging`, then ran `npx wrangler rollback --env staging --yes --message "Practice rollback drill for Step 18"` -> `SUCCESS Worker Version d2117245-1c9a-488d-9e71-0485bd728bd0 has been deployed to 100% of traffic.`
- **Cross-Client Verification (`67ulyE838jqc0cgOVOIKgxD2AtIQiAXl`):** Verified live in **claude.ai** (`claude.png`) and **ChatGPT** (`chatgpt.png`) across all widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`, `EventsFeed`), confirmation gates, grounded policy abstention, and `list_audit_logs`. (`Claude Desktop` pass will be added once installed locally.)

---

## Reflection

- **Learned:** Separating staging and production means isolating not only Worker names, but also D1 auth databases, KV namespaces, Queues, Hyperdrives, Neon branches, and secrets so test traffic never leaks into production.
- **Hard:** Hitting the Cloudflare Free plan's 10-Hyperdrive limit on the previous account and moving Step 18+ cleanly to a dedicated Cloudflare account while verifying a real staging rollback.
- **Next on my own:** In Step 19, I will build an intent-driven Generative UI dashboard from approved blocks while keeping every security and tenant boundary intact.
