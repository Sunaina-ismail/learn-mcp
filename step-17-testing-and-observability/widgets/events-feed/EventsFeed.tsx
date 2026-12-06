import { useState } from "react";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

interface FeedEventItem {
  eventId: string;
  name: "order.created" | "sales.threshold_reached";
  timestamp: string;
  cursor: string;
  data: Record<string, unknown>;
}

interface EventsFeedPayload extends Record<string, unknown> {
  orgName?: string;
  cursor?: string;
  events?: FeedEventItem[];
  hasMore?: boolean;
}

function deduplicateEvents(items: FeedEventItem[]): FeedEventItem[] {
  const seen = new Set<string>();
  const unique: FeedEventItem[] = [];
  for (const item of items) {
    if (seen.has(item.eventId)) continue;
    seen.add(item.eventId);
    unique.push(item);
  }
  return unique;
}

export function EventsFeed() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<EventsFeedPayload>("StockroomEventsFeed");

  const [busy, setBusy] = useState(false);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const uniqueEvents = deduplicateEvents(payload?.events ?? []);

  async function refreshEvents(sinceCursor?: string) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "list_recent_events",
        arguments: { ...(sinceCursor ? { sinceCursor } : {}), limit: 20 },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const next = extractToolPayload<EventsFeedPayload>(res);
      if (next) {
        setPayload((prev) => {
          if (!sinceCursor) return next;
          const merged = deduplicateEvents([
            ...(prev?.events ?? []),
            ...(next.events ?? []),
          ]);
          return { ...next, events: merged };
        });
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to load recent events.");
    } finally {
      setBusy(false);
    }
  }

  async function triggerReportTask(fiscalYear: number) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    setActionBanner(null);
    try {
      const res = (await app.callServerTool({
        name: "generate_sales_report",
        arguments: { fiscalYear, months: 12 },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const started = extractToolPayload<{ taskId?: string; reportId?: string }>(res);
      const id = started?.taskId ?? started?.reportId ?? "queued";
      setActionBanner(`Started sales report task ${id} for FY ${fiscalYear}.`);
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to start sales report task.");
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
        <p className="sr-sub">Loading company event feed…</p>
      </div>
    );
  }

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — Company Events` : "Company Events"}
          </h2>
          <p className="sr-sub">
            Cursor: <code>{payload.cursor ?? "0"}</code> · Deduplicated by <code>eventId</code>
          </p>
        </div>
        <div className="sr-tabs" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className="sr-btn"
            disabled={!app || busy}
            onClick={() => void refreshEvents()}
          >
            Refresh All
          </button>
          <button
            type="button"
            className="sr-btn sr-btn--active"
            disabled={!app || busy || !payload.cursor}
            onClick={() => void refreshEvents(payload.cursor)}
          >
            Poll New Events
          </button>
        </div>
      </div>

      {toolError && <div className="sr-banner sr-banner--error">{toolError}</div>}
      {actionBanner && <div className="sr-banner sr-banner--info">{actionBanner}</div>}

      {uniqueEvents.length === 0 ? (
        <div className="sr-banner sr-banner--info">
          No recent domain events yet. Create an order to emit <code>order.created</code> or cross your monthly threshold for <code>sales.threshold_reached</code>.
        </div>
      ) : (
        <table className="sr-table">
          <thead>
            <tr>
              <th>Seq</th>
              <th>Event</th>
              <th>Summary</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {uniqueEvents.map((evt) => {
              const isThreshold = evt.name === "sales.threshold_reached";
              const year = isThreshold
                ? Number(String(evt.data.month ?? "").slice(0, 4)) || new Date().getUTCFullYear()
                : Number(String(evt.data.orderDate ?? "").slice(0, 4)) || new Date().getUTCFullYear();
              return (
                <tr key={evt.eventId}>
                  <td>
                    <code>{evt.cursor}</code>
                  </td>
                  <td>
                    <strong>{evt.name}</strong>
                    <div className="sr-sub">{evt.eventId}</div>
                  </td>
                  <td>
                    {isThreshold ? (
                      <>
                        Month {String(evt.data.month ?? "—")} reached $
                        {Number(evt.data.monthlyTotalUsd ?? 0).toFixed(2)}{" "}
                        {String(evt.data.currency ?? "USD")} (threshold $
                        {Number(evt.data.thresholdUsd ?? 0).toFixed(2)})
                      </>
                    ) : (
                      <>
                        Order <code>{String(evt.data.orderId ?? "—")}</code> ·{" "}
                        {String(evt.data.customerName ?? "Customer")} · $
                        {Number(evt.data.totalUsd ?? 0).toFixed(2)} (
                        {String(evt.data.status ?? "pending")})
                      </>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={!app || busy}
                      onClick={() => void triggerReportTask(year)}
                    >
                      Run FY {year} Task
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
