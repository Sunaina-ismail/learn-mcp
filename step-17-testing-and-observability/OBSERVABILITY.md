# Observability Guide (`learn-mcp-step-17`)

Where to look when a tool call, background job, or client connection misbehaves.

## 1. Enabled Telemetry (`wrangler.jsonc`)

- **Workers Logs (`observability.logs.enabled = true`, `invocation_logs = true`):** Captures every HTTP `/mcp` invocation, queue batch, workflow step, and structured JSON log emitted by our server.
- **Workers Traces (`observability.traces.enabled = true`, `head_sampling_rate = 1`):** Records 100% of requests at bootcamp scale so every trace from Claude or ChatGPT can be inspected end-to-end.

## 2. Structured Log & Span Schemas

| Event `kind` | Emitted By | Fields | Purpose |
| --- | --- | --- | --- |
| `mcp_audit` | `src/audit.ts` | `auditId`, `orgId`, `actorId`, `actorType`, `role`, `tool`, `requestId`, `outcome`, `reasonCode`, `durationMs` | Security & compliance trail without PII or secrets |
| `mcp_span` | `src/telemetry.ts` | `spanName`, `traceId`, `orgId`, `status`, `durationMs`, `errorType`, `attributes` | Latency breakdown across Postgres (`db.forTenant`), Queues, and Workflows |
| `mcp_metric` | `src/telemetry.ts` | `metric`, `tool`, `orgId`, `outcome`, `durationMs`, `errorType` | Per-tool error rates and latency tracking |

## 3. Where to Look in Cloudflare Dashboard

1. **Tool returns wrong error or 401/403:**
   - Open **Workers & Pages → `learn-mcp-step-17` → Observability → Logs**.
   - Filter by `"kind":"mcp_audit"` and `orgId` or `requestId` to see whether the call was blocked by `requireScopes` (`403 insufficient_scope`), D1 role check (`role_forbidden`), rate limit (`rate_limited`), or confirmation (`confirmation_context_mismatch`).
2. **Slow tool or timeout (`>2s`):**
   - Open **Observability → Traces** and select the slow `/mcp` trace.
   - Check `db.forTenant` spans (`durationMs`) — if > 1000ms, check Neon branch cold-start or Hyperdrive pooling (`caching: disabled` verified).
3. **Bulk import or event webhook didn't finish:**
   - Check **Queues** (`learn-mcp-step-17-order-imports`, `learn-mcp-step-17-events`, and their `-dlq` dead-letter queues) + search Logs for `events_queue_consumer` (`member_removed_mid_run`, `role_demoted_mid_run`) or `Workflows` (`learn-mcp-step-17-sales-report`).
4. **Live tail during debugging:**
   - Run `npx wrangler tail` inside `step-17-testing-and-observability/`.
