import { redactSecrets } from "./security";

export interface SpanRecord {
  kind: "mcp_span";
  spanName: string;
  traceId: string;
  orgId: string;
  status: "ok" | "error";
  durationMs: number;
  errorType?: string;
  attributes?: Record<string, string | number | boolean>;
  timestamp: string;
}

export interface MetricRecord {
  kind: "mcp_metric";
  metric: "mcp.tool.call";
  tool: string;
  orgId: string;
  outcome: string;
  durationMs: number;
  errorType?: string;
  timestamp: string;
}

function sanitizeAttrs(
  attrs?: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> | undefined {
  if (!attrs) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    out[k] = typeof v === "string" ? redactSecrets(v).slice(0, 120) : v;
  }
  return out;
}

/**
 * Wraps an async operation (database transaction, queue enqueue, workflow start,
 * or MCP tool handler) in a structured timing span logged to Workers Logs / Traces.
 */
export async function withSpan<T>(
  spanName: string,
  meta: {
    traceId?: string;
    orgId?: string;
    attributes?: Record<string, string | number | boolean | undefined>;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await fn();
    const record: SpanRecord = {
      kind: "mcp_span",
      spanName,
      traceId: meta.traceId ?? "none",
      orgId: meta.orgId ?? "none",
      status: "ok",
      durationMs: Math.max(0, Date.now() - started),
      attributes: sanitizeAttrs(meta.attributes),
      timestamp: new Date().toISOString(),
    };
    console.log(JSON.stringify(record));
    return result;
  } catch (err) {
    const record: SpanRecord = {
      kind: "mcp_span",
      spanName,
      traceId: meta.traceId ?? "none",
      orgId: meta.orgId ?? "none",
      status: "error",
      durationMs: Math.max(0, Date.now() - started),
      errorType: err instanceof Error ? err.name : "UnknownError",
      attributes: sanitizeAttrs(meta.attributes),
      timestamp: new Date().toISOString(),
    };
    console.log(JSON.stringify(record));
    throw err;
  }
}

export function emitToolMetric(params: {
  tool: string;
  orgId: string;
  outcome: string;
  durationMs: number;
  errorType?: string;
}): void {
  const metric: MetricRecord = {
    kind: "mcp_metric",
    metric: "mcp.tool.call",
    tool: params.tool,
    orgId: params.orgId,
    outcome: params.outcome,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    ...(params.errorType ? { errorType: params.errorType } : {}),
    timestamp: new Date().toISOString(),
  };
  console.log(JSON.stringify(metric));
}
