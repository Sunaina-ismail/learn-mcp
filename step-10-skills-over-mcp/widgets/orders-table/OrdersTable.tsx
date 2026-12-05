import { useState } from "react";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

interface OrderSummaryRow {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  city: string;
  line_items: number;
  total_units: number;
  total_usd: number;
}

interface OrdersTablePayload extends Record<string, unknown> {
  orgName?: string;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  truncated?: boolean;
  orders: OrderSummaryRow[];
}

interface OrderDetail extends Record<string, unknown> {
  orderId: string;
  orderDate: string;
  status: string;
  customerName: string;
  city: string;
  totalUsd: number;
  items: Array<{
    lineNum: number;
    productName: string;
    quantity: number;
    unitPriceUsd: number;
    lineTotalUsd: number;
  }>;
}

const STATUS_FILTERS = ["all", "pending", "paid", "shipped", "delivered", "cancelled"] as const;

export function OrdersTable() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<OrdersTablePayload>("StockroomOrdersTable");

  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [busy, setBusy] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function fetchOrders(nextStatus: string, cursor?: string) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    setNotice(null);
    try {
      const args: Record<string, unknown> = { limit: 10 };
      if (nextStatus !== "all") args.status = nextStatus;
      if (cursor) args.cursor = cursor;

      const res = (await app.callServerTool({
        name: "list_orders",
        arguments: args,
      })) as ToolResultLike;

      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const next = extractToolPayload<OrdersTablePayload>(res);
      if (next) {
        setPayload(next);
        setSelectedOrder(null);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to load orders.");
    } finally {
      setBusy(false);
    }
  }

  async function inspectOrder(orderId: string) {
    if (!app) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_order",
        arguments: { orderId },
      })) as ToolResultLike;

      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }
      const data = extractToolPayload<{ order: OrderDetail }>(res);
      if (data?.order) {
        setSelectedOrder(data.order);
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `User inspected order ${data.order.orderId} (${data.order.customerName}, $${data.order.totalUsd.toFixed(2)}).`,
            },
          ],
        });
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to fetch order.");
    } finally {
      setBusy(false);
    }
  }

  async function exportCsv() {
    if (!app || !payload?.orders.length) return;
    const header = "order_id,order_date,status,customer_name,city,line_items,total_units,total_usd";
    const lines = payload.orders.map((o) =>
      [
        o.order_id,
        o.order_date,
        o.status,
        `"${String(o.customer_name).replace(/"/g, '""')}"`,
        `"${String(o.city).replace(/"/g, '""')}"`,
        o.line_items,
        o.total_units,
        o.total_usd.toFixed(2),
      ].join(","),
    );
    const csv = [header, ...lines].join("\n");
    const { isError } = await app.downloadFile({
      contents: [
        {
          type: "resource",
          resource: {
            uri: "file:///stockroom-orders.csv",
            mimeType: "text/csv",
            text: csv,
          },
        },
      ],
    });
    setNotice(
      isError
        ? "Host declined file download."
        : "Exported visible orders as stockroom-orders.csv.",
    );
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
        <p className="sr-sub">Loading company orders table…</p>
      </div>
    );
  }

  const orders = payload.orders ?? [];

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — Orders` : "Company Orders"}
          </h2>
          <p className="sr-sub">
            Showing {orders.length} order(s)
            {payload.truncated ? " (trimmed to host payload limit)" : ""}
          </p>
        </div>
        <button
          type="button"
          className="sr-btn"
          disabled={busy || orders.length === 0}
          onClick={() => void exportCsv()}
        >
          Export CSV
        </button>
      </div>

      <div className="sr-tabs" role="tablist" aria-label="Filter orders by status">
        {STATUS_FILTERS.map((status) => (
          <button
            key={status}
            type="button"
            role="tab"
            aria-selected={statusFilter === status}
            className={`sr-btn ${statusFilter === status ? "sr-btn--active" : ""}`}
            disabled={busy}
            onClick={() => {
              setStatusFilter(status);
              void fetchOrders(status);
            }}
          >
            {status === "all" ? "All" : status}
          </button>
        ))}
      </div>

      {toolError && <div className="sr-banner sr-banner--error">{toolError}</div>}
      {notice && <div className="sr-banner sr-banner--info">{notice}</div>}

      {orders.length === 0 ? (
        <div className="sr-banner sr-banner--info">
          No orders matched this filter in your company.
        </div>
      ) : (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Date</th>
                <th>Customer</th>
                <th>Status</th>
                <th className="sr-num">Units</th>
                <th className="sr-num">Total</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.order_id}>
                  <td>
                    <code>{order.order_id}</code>
                  </td>
                  <td>{order.order_date}</td>
                  <td>
                    <div>{order.customer_name}</div>
                    <div className="sr-sub">{order.city}</div>
                  </td>
                  <td>
                    <span className={`sr-pill sr-pill--${order.status}`}>
                      {order.status}
                    </span>
                  </td>
                  <td className="sr-num">{order.total_units}</td>
                  <td className="sr-num">${Number(order.total_usd).toFixed(2)}</td>
                  <td>
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={busy}
                      onClick={() => void inspectOrder(order.order_id)}
                    >
                      Details
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedOrder && (
        <div className="sr-drawer">
          <div className="sr-header" style={{ marginBottom: 8 }}>
            <div>
              <strong>
                {selectedOrder.orderId} — {selectedOrder.customerName}
              </strong>
              <div className="sr-sub">
                {selectedOrder.orderDate} · {selectedOrder.city} ·{" "}
                {selectedOrder.status}
              </div>
            </div>
            <button
              type="button"
              className="sr-btn"
              onClick={() =>
                void app?.sendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `Summarize order ${selectedOrder.orderId} (${selectedOrder.customerName}, $${selectedOrder.totalUsd.toFixed(2)}) for me.`,
                    },
                  ],
                })
              }
            >
              Ask in Chat
            </button>
          </div>
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Product</th>
                  <th className="sr-num">Qty</th>
                  <th className="sr-num">Unit</th>
                  <th className="sr-num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {selectedOrder.items.map((item) => (
                  <tr key={item.lineNum}>
                    <td>{item.lineNum}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">${item.unitPriceUsd.toFixed(2)}</td>
                    <td className="sr-num">${item.lineTotalUsd.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="sr-footer">
        <button
          type="button"
          className="sr-btn"
          disabled={busy}
          onClick={() => void fetchOrders(statusFilter)}
        >
          Refresh
        </button>
        {payload.hasMore && payload.nextCursor && (
          <button
            type="button"
            className="sr-btn sr-btn--primary"
            disabled={busy}
            onClick={() =>
              void fetchOrders(statusFilter, payload.nextCursor ?? undefined)
            }
          >
            Next Page →
          </button>
        )}
      </div>
    </div>
  );
}
