# Step 18 — Release & Rollback Checklist

## 1. Environments & Isolation Matrix

| Resource | Staging (`--env staging`) | Production (default) |
| --- | --- | --- |
| Worker Name | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| D1 Auth DB | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV Namespace | `learn-mcp-step-18-staging-tenant-kv` | `learn-mcp-step-18-tenant-kv` |
| Queues | `learn-mcp-step-18-staging-*` | `learn-mcp-step-18-*` |
| Workflow | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Hyperdrives (`caching: disabled`) | `learn-mcp-step-18-staging*` | `learn-mcp-step-18*` |
| Neon Branch | `step-18-staging` | `step-18` |
| Secrets | Isolated `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` | Isolated `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` |

## 2. Release Steps (Versioning, Gradual Rollout & Gates)

1. Run `bash scripts/check-architecture.sh`, `npm run typecheck`, `npm test`, and `npm run db:verify-rls`.
2. Deploy to **staging**: `npm run deploy:staging`.
3. Verify staging OAuth metadata (`200`), unauthenticated `/mcp` (`401`), and cross-client smoke test.
4. For gradual rollout on production:
   - Upload version without shifting 100% traffic immediately: `npx wrangler versions upload`
   - Shift partial traffic (e.g. 10% -> 50% -> 100%): `npx wrangler versions deploy`
5. Update `CHANGELOG` / `NOTES.md` with deployed version ID and smoke results.

## 3. Rollback Procedure

If error rates spike or a tool/widget breaks after release:
- Staging: `npm run rollback:staging` (`npx wrangler rollback --env staging --yes`)
- Production: `npm run rollback:prod` (`npx wrangler rollback --yes`)
- Verify previous version ID is active and `/mcp` responds `401` (unauth) + `200` on PRM.

## 4. Post-Release Observability Watchlist (First 60 Minutes)

- **Cloudflare Workers Logs / Traces:**
  - Filter `mcp_span` (`db.forTenant`, `queue.events.batch`, `queue.order_imports.batch`) for `status: "error"` or elevated `durationMs`.
  - Filter `mcp_metric` (`mcp.tool.call`) for unexpected `errorType` spikes.
  - Filter `mcp_audit` for unexpected `denied` spikes or missing `confirmation_required` guardrails.
- **5xx / 4xx Rate:** Check Workers Analytics for any `5xx` surge or OAuth `401` loop caused by audience mismatch.
