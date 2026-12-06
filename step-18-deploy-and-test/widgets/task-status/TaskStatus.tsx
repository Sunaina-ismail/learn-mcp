import { useEffect, useState } from "react";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

interface TaskReportSummary {
  fiscalYear?: number;
  totals?: {
    orderCount: number;
    lineItemCount: number;
    totalUnits: number;
    totalRevenueUsd: number;
  };
  byMonth?: Array<{ month: string; orderCount: number; units: number; revenueUsd: number }>;
  topProducts?: Array<{ productId: string; productName: string; units: number; revenueUsd: number }>;
  topCustomers?: Array<{ customerId: string; customerName: string; orderCount: number; revenueUsd: number }>;
}

interface TaskStatusPayload extends Record<string, unknown> {
  taskId?: string;
  reportId?: string;
  orgName?: string;
  fiscalYear?: number;
  months?: number;
  status?: string;
  currentStep?: string;
  progressPercent?: number;
  progressMessage?: string;
  summaryText?: string;
  workflowStatus?: string | null;
  refusedReason?: string | null;
  errorMessage?: string | null;
  reportData?: TaskReportSummary;
  pollIntervalMs?: number;
}

const TERMINAL_STATUSES = new Set(["published", "refused", "cancelled", "failed", "completed"]);

export function TaskStatus() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<TaskStatusPayload>("StockroomTaskStatus");

  const [busy, setBusy] = useState(false);

  const reportId = String(payload?.reportId ?? payload?.taskId ?? "");
  const status = String(payload?.status ?? "running");
  const isTerminal = TERMINAL_STATUSES.has(status);
  const progressPercent = Number(
    payload?.progressPercent ?? (status === "published" ? 100 : status === "waiting_approval" ? 85 : 10),
  );

  async function refreshStatus() {
    if (!app || !reportId) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_report_status",
        arguments: { reportId },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const next = extractToolPayload<TaskStatusPayload>(res);
      if (next) {
        setPayload((prev) => ({ ...(prev ?? {}), ...next }));
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to poll task status.");
    } finally {
      setBusy(false);
    }
  }

  async function approveDraft(approved: boolean) {
    if (!app || !reportId) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "approve_report",
        arguments: { reportId, approved },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      setTimeout(() => void refreshStatus(), 1200);
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to send approval.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!app || !reportId || isTerminal) return;
    const intervalMs = Number(payload?.pollIntervalMs ?? 2000);
    const id = window.setInterval(() => {
      void refreshStatus();
    }, Math.max(1200, intervalMs));
    return () => window.clearInterval(id);
  }, [app, reportId, isTerminal, payload?.pollIntervalMs]);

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
        <p className="sr-sub">Connecting to sales report task…</p>
      </div>
    );
  }

  const reportData = payload.reportData;
  const totals = reportData?.totals;
  const topProducts = reportData?.topProducts ?? [];
  const byMonth = reportData?.byMonth ?? [];

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — Sales Report Task` : "Sales Report Task"}
          </h2>
          <p className="sr-sub">
            Task ID: <code>{reportId || "—"}</code> · FY {payload.fiscalYear ?? "—"} (
            {payload.months ?? 12} months)
          </p>
        </div>
        <button
          type="button"
          className="sr-btn"
          disabled={!app || !reportId || busy}
          onClick={() => void refreshStatus()}
        >
          {busy ? "Refreshing…" : "Refresh Status"}
        </button>
      </div>

      <div style={{ marginBottom: 14 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 12,
            marginBottom: 6,
            color: "var(--sr-ink)",
          }}
        >
          <span>
            Status: <strong>{status}</strong> ({payload.currentStep ?? "queued"})
          </span>
          <span>{Math.min(100, Math.max(0, progressPercent))}%</span>
        </div>
        <div
          role="progressbar"
          aria-valuenow={progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
          style={{
            width: "100%",
            height: 10,
            borderRadius: 999,
            background: "var(--sr-surface-alt)",
            border: "1px solid var(--sr-line)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              width: `${Math.min(100, Math.max(4, progressPercent))}%`,
              height: "100%",
              background:
                status === "failed" || status === "cancelled" || status === "refused"
                  ? "#dc2626"
                  : "var(--sr-accent)",
              transition: "width 250ms ease",
            }}
          />
        </div>
        {payload.progressMessage && (
          <p className="sr-sub" style={{ marginTop: 6 }}>
            {payload.progressMessage}
          </p>
        )}
      </div>

      {toolError && <div className="sr-banner sr-banner--error">{toolError}</div>}

      {status === "waiting_input" && (
        <div className="sr-banner sr-banner--info" style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 8 }}>
            <strong>Input required:</strong> This report spans {payload.months ?? 12} months (&gt; 1 year).
            Respond in your MCP client via <code>tasks/update</code> to confirm or cancel.
          </div>
          <button
            type="button"
            className="sr-btn"
            disabled={!app}
            onClick={() =>
              void app?.sendMessage({
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `Please confirm or cancel large sales report task ${reportId}.`,
                  },
                ],
              })
            }
          >
            Reply in Chat
          </button>
        </div>
      )}

      {status === "waiting_approval" && (
        <div className="sr-banner sr-banner--info" style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 8 }}>
            Draft sales report is ready and waiting for admin approval.
          </div>
          <div className="sr-tabs" style={{ marginBottom: 0 }}>
            <button
              type="button"
              className="sr-btn sr-btn--active"
              disabled={!app || busy}
              onClick={() => void approveDraft(true)}
            >
              Approve & Publish
            </button>
            <button
              type="button"
              className="sr-btn"
              disabled={!app || busy}
              onClick={() => void approveDraft(false)}
            >
              Reject
            </button>
          </div>
        </div>
      )}

      {(status === "cancelled" || status === "refused" || status === "failed") && (
        <div className="sr-banner sr-banner--error" style={{ marginBottom: 12 }}>
          {payload.refusedReason ?? payload.errorMessage ?? `Task ended with status "${status}".`}
        </div>
      )}

      {totals && (
        <>
          <div className="sr-kpis">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Orders</div>
              <div className="sr-kpi-value">{totals.orderCount}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Units Sold</div>
              <div className="sr-kpi-value">{totals.totalUnits}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Revenue (USD)</div>
              <div className="sr-kpi-value">${Number(totals.totalRevenueUsd ?? 0).toFixed(2)}</div>
            </div>
          </div>

          {topProducts.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <h3 className="sr-sub" style={{ fontWeight: 600, marginBottom: 6 }}>
                Top Products
              </h3>
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Units</th>
                    <th>Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {topProducts.slice(0, 5).map((p) => (
                    <tr key={p.productId}>
                      <td>{p.productName}</td>
                      <td>{p.units}</td>
                      <td>${Number(p.revenueUsd).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {byMonth.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <h3 className="sr-sub" style={{ fontWeight: 600, marginBottom: 6 }}>
                Monthly Breakdown
              </h3>
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>Orders</th>
                    <th>Units</th>
                    <th>Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {byMonth.map((m) => (
                    <tr key={m.month}>
                      <td>{m.month}</td>
                      <td>{m.orderCount}</td>
                      <td>{m.units}</td>
                      <td>${Number(m.revenueUsd).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
