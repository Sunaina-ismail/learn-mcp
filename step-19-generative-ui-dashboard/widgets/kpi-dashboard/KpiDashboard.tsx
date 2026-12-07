import { useState } from "react";
import { BarRow, KpiCard, KpiGrid, Panel, StatusBadge } from "../shared/components";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

type Period = "all" | "last_30_days" | "last_90_days" | "ytd";

interface RankedItem {
  name: string;
  orders: number;
  revenue_usd: number;
}

interface DashboardPayload extends Record<string, unknown> {
  orgName?: string;
  period: Period;
  currency?: string;
  kpis: {
    orders: number;
    unitsSold: number;
    revenueUsd: number;
    pendingOrders: number;
    draftItems: number;
  };
  topCustomers: RankedItem[];
  topProducts: RankedItem[];
  latestImport: { importId: string; status: string } | null;
  latestReport: { reportId: string; status: string } | null;
}

const PERIOD_LABELS: Record<Period, string> = {
  all: "All Time",
  last_30_days: "Last 30 Days",
  last_90_days: "Last 90 Days",
  ytd: "Year to Date",
};

export function KpiDashboard() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<DashboardPayload>("StockroomKpiDashboard");

  const [busy, setBusy] = useState(false);

  async function switchPeriod(period: Period) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_sales_dashboard",
        arguments: { period },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const next = extractToolPayload<DashboardPayload>(res);
        if (next) setPayload(next);
      }
    } catch (e) {
      setToolError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function discussInChat() {
    if (!app || !payload) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Summarize the ${PERIOD_LABELS[payload.period] ?? payload.period} KPI dashboard for ${payload.orgName ?? "my company"} ($${payload.kpis.revenueUsd.toFixed(2)} across ${payload.kpis.orders} orders, ${payload.kpis.pendingOrders} pending).`,
        },
      ],
    });
  }

  if (connectionError) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-banner sr-banner--error">
          {connectionError instanceof Error ? connectionError.message : String(connectionError)}
        </div>
      </div>
    );
  }

  if (!isConnected || !payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-sub">Loading executive KPI dashboard…</div>
      </div>
    );
  }

  const maxCust = Math.max(1, ...payload.topCustomers.map((c) => c.revenue_usd));
  const maxProd = Math.max(1, ...payload.topProducts.map((p) => p.revenue_usd));

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — ` : ""}Executive KPI Dashboard
          </h2>
          <p className="sr-sub">
            {PERIOD_LABELS[payload.period] ?? payload.period} · Non-cancelled revenue + live draft & async status
          </p>
        </div>
        <button className="sr-btn" type="button" onClick={discussInChat}>
          Discuss in Chat
        </button>
      </div>

      <div className="sr-tabs" role="tablist" aria-label="Dashboard time window">
        {(["all", "last_30_days", "last_90_days", "ytd"] as Period[]).map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={payload.period === p}
            disabled={busy}
            className={payload.period === p ? "sr-btn sr-btn--active" : "sr-btn"}
            onClick={() => switchPeriod(p)}
          >
            {PERIOD_LABELS[p]}
          </button>
        ))}
      </div>

      {toolError ? <div className="sr-banner sr-banner--error">{toolError}</div> : null}

      <KpiGrid>
        <KpiCard label="REVENUE" value={`$${payload.kpis.revenueUsd.toFixed(2)}`} />
        <KpiCard label="ORDERS" value={payload.kpis.orders} />
        <KpiCard label="UNITS SOLD" value={payload.kpis.unitsSold} />
        <KpiCard label="PENDING" value={payload.kpis.pendingOrders} />
        <KpiCard label="MY DRAFT ITEMS" value={payload.kpis.draftItems} />
      </KpiGrid>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: 10,
          marginBottom: 10,
        }}
      >
        <Panel title="Top Customers" subtitle="By non-cancelled revenue">
          {payload.topCustomers.length === 0 ? (
            <div className="sr-sub">No customer sales in this period.</div>
          ) : (
            payload.topCustomers.map((c) => (
              <BarRow
                key={c.name}
                label={c.name}
                amountLabel={`$${c.revenue_usd.toFixed(2)} (${c.orders})`}
                pct={(c.revenue_usd / maxCust) * 100}
              />
            ))
          )}
        </Panel>

        <Panel title="Top Products" subtitle="By non-cancelled revenue">
          {payload.topProducts.length === 0 ? (
            <div className="sr-sub">No product sales in this period.</div>
          ) : (
            payload.topProducts.map((p) => (
              <BarRow
                key={p.name}
                label={p.name}
                amountLabel={`$${p.revenue_usd.toFixed(2)} (${p.orders})`}
                pct={(p.revenue_usd / maxProd) * 100}
              />
            ))
          )}
        </Panel>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <span className="sr-sub">Async Operations:</span>
        {payload.latestImport ? (
          <StatusBadge
            tone={payload.latestImport.status === "completed" ? "success" : "warn"}
            text={`Import ${payload.latestImport.importId}: ${payload.latestImport.status}`}
          />
        ) : (
          <StatusBadge tone="neutral" text="No bulk imports yet" />
        )}
        {payload.latestReport ? (
          <StatusBadge
            tone={payload.latestReport.status === "published" ? "success" : "warn"}
            text={`Report ${payload.latestReport.reportId}: ${payload.latestReport.status}`}
          />
        ) : (
          <StatusBadge tone="neutral" text="No sales reports yet" />
        )}
      </div>
    </div>
  );
}
