import { useState } from "react";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

type GroupBy = "month" | "product" | "customer";

interface BreakdownRow {
  month?: string;
  product_name?: string;
  category_name?: string;
  customer_name?: string;
  city?: string;
  order_count: number;
  units_sold: number;
  revenue_usd: number;
}

interface SalesChartPayload extends Record<string, unknown> {
  orgName?: string;
  groupBy: GroupBy;
  totals: {
    order_count: number;
    total_units: number;
    total_revenue_usd: number;
  };
  breakdown: BreakdownRow[];
}

function rowLabel(row: BreakdownRow, groupBy: GroupBy): string {
  if (groupBy === "month") return String(row.month ?? "Unknown");
  if (groupBy === "product") return String(row.product_name ?? "Product");
  return String(row.customer_name ?? "Customer");
}

export function SalesChart() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<SalesChartPayload>("StockroomSalesChart");

  const [busy, setBusy] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  async function switchGroup(groupBy: GroupBy) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    setActiveIndex(null);
    try {
      const res = (await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy, limit: 12 },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const next = extractToolPayload<SalesChartPayload>(res);
      if (next) {
        setPayload(next);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to load chart.");
    } finally {
      setBusy(false);
    }
  }

  if (connectionError) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-banner sr-banner--error">
          Host connection failed: {connectionError.message}
        </div>
      </div>
    );
  }

  if (!isConnected || !payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <p className="sr-sub">Loading sales summary chart…</p>
      </div>
    );
  }

  const breakdown = payload.breakdown ?? [];
  const maxRevenue = Math.max(
    1,
    ...breakdown.map((row) => Number(row.revenue_usd) || 0),
  );
  const svgHeight = Math.max(120, breakdown.length * 36 + 16);

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — Sales Chart` : "Sales Summary"}
          </h2>
          <p className="sr-sub">Non-cancelled revenue grouped by {payload.groupBy}</p>
        </div>
        <button
          type="button"
          className="sr-btn"
          disabled={!app || breakdown.length === 0}
          onClick={() => {
            const top = [...breakdown].sort((a, b) => b.revenue_usd - a.revenue_usd)[0];
            if (!top || !app) return;
            void app.sendMessage({
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Analyze our top ${payload.groupBy} performer (${rowLabel(top, payload.groupBy)}: $${Number(top.revenue_usd).toFixed(2)}) and suggest next steps.`,
                },
              ],
            });
          }}
        >
          Discuss in Chat
        </button>
      </div>

      <div className="sr-kpis">
        <div className="sr-kpi">
          <div className="sr-kpi-label">Orders</div>
          <div className="sr-kpi-value">{payload.totals?.order_count ?? 0}</div>
        </div>
        <div className="sr-kpi">
          <div className="sr-kpi-label">Units Sold</div>
          <div className="sr-kpi-value">{payload.totals?.total_units ?? 0}</div>
        </div>
        <div className="sr-kpi">
          <div className="sr-kpi-label">Revenue (USD)</div>
          <div className="sr-kpi-value">
            ${Number(payload.totals?.total_revenue_usd ?? 0).toFixed(2)}
          </div>
        </div>
      </div>

      <div className="sr-tabs" role="tablist" aria-label="Group revenue by">
        {(["month", "product", "customer"] as const).map((group) => (
          <button
            key={group}
            type="button"
            role="tab"
            aria-selected={payload.groupBy === group}
            className={`sr-btn ${payload.groupBy === group ? "sr-btn--active" : ""}`}
            disabled={busy}
            onClick={() => void switchGroup(group)}
          >
            By {group[0]!.toUpperCase() + group.slice(1)}
          </button>
        ))}
      </div>

      {toolError && <div className="sr-banner sr-banner--error">{toolError}</div>}

      {breakdown.length === 0 ? (
        <div className="sr-banner sr-banner--info">
          No non-cancelled sales records exist for this period yet.
        </div>
      ) : (
        <svg
          width="100%"
          viewBox={`0 0 600 ${svgHeight}`}
          role="img"
          aria-label={`Sales revenue bar chart grouped by ${payload.groupBy}`}
          style={{ display: "block", marginBottom: 12 }}
        >
          <title>Sales revenue grouped by {payload.groupBy}</title>
          {breakdown.map((row, idx) => {
            const label = rowLabel(row, payload.groupBy);
            const rev = Number(row.revenue_usd) || 0;
            const barWidth = Math.max(4, Math.round((rev / maxRevenue) * 320));
            const y = 10 + idx * 36;
            const isActive = activeIndex === idx;
            return (
              <g
                key={`${label}-${idx}`}
                transform={`translate(0, ${y})`}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
              >
                <text
                  x="4"
                  y="18"
                  fontSize="12"
                  fill="var(--sr-ink)"
                  fontWeight={isActive ? "700" : "500"}
                >
                  {label.length > 22 ? `${label.slice(0, 21)}…` : label}
                </text>
                <rect
                  x="175"
                  y="4"
                  width="320"
                  height="20"
                  rx="4"
                  fill="var(--sr-surface-alt)"
                  stroke="var(--sr-line)"
                />
                <rect
                  x="175"
                  y="4"
                  width={barWidth}
                  height="20"
                  rx="4"
                  fill="var(--sr-accent)"
                  opacity={activeIndex === null || isActive ? 1 : 0.65}
                />
                <text
                  x="594"
                  y="18"
                  textAnchor="end"
                  fontSize="12"
                  fill="var(--sr-ink)"
                  fontWeight="600"
                >
                  ${rev.toFixed(2)}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}
