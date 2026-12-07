import { type FormEvent, useEffect, useState } from "react";
import {
  extractToolError,
  extractToolPayload,
  type ToolResultLike,
  useStockroomApp,
} from "../shared/useStockroomApp";

interface CustomerOption {
  customerId: string;
  customerName: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  priceUsd: number;
}

interface OrderFormPayload extends Record<string, unknown> {
  orgName?: string;
  currency?: string;
  customers: CustomerOption[];
  products: ProductOption[];
}

interface CreatedOrderReceipt extends Record<string, unknown> {
  orderId: string;
  orderDate: string;
  status: string;
  customerName: string;
  totalUsd: number;
}

interface DraftLine {
  productId: string;
  quantity: number;
}

export function OrderForm() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    toolError,
    setToolError,
    safeAreaStyle,
  } = useStockroomApp<OrderFormPayload>("StockroomOrderForm");

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [status, setStatus] = useState<"pending" | "paid">("pending");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderReceipt | null>(
    null,
  );
  const [superseded, setSuperseded] = useState(false);

  useEffect(() => {
    if (!payload) return;
    if (!customerId && payload.customers.length > 0) {
      setCustomerId(payload.customers[0]!.customerId);
    }
    if (lines.length === 0 && payload.products.length > 0) {
      setLines([{ productId: payload.products[0]!.productId, quantity: 1 }]);
    }
  }, [payload, customerId, lines.length]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const seq = Date.now() + Math.random();
    const channel = new BroadcastChannel("stockroom-order-form");
    channel.onmessage = (event: MessageEvent<{ seq?: number }>) => {
      if ((event.data?.seq ?? 0) > seq) {
        setSuperseded(true);
      }
    };
    channel.postMessage({ seq });
    return () => channel.close();
  }, []);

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
        <p className="sr-sub">Loading company customers &amp; products…</p>
      </div>
    );
  }

  const customers = payload.customers ?? [];
  const products = payload.products ?? [];
  const productById = new Map(products.map((p) => [p.productId, p]));

  const estimatedTotal = lines.reduce((sum, line) => {
    const product = productById.get(line.productId);
    return sum + (product ? product.priceUsd * line.quantity : 0);
  }, 0);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!app || superseded || submitting) return;
    setToolError(null);

    if (!customerId || lines.length === 0) {
      setToolError("Select a customer and at least one product line.");
      return;
    }

    const uniqueIds = new Set(lines.map((l) => l.productId));
    if (uniqueIds.size !== lines.length) {
      setToolError(
        "Combine duplicate products into one line item before submitting.",
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = (await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          orderDate,
          status,
          items: lines.map((l) => ({
            productId: l.productId,
            quantity: Number(l.quantity),
          })),
        },
      })) as ToolResultLike;

      const err = extractToolError(res);
      if (err) {
        setToolError(err);
        return;
      }

      const parsed = extractToolPayload<{ order: CreatedOrderReceipt }>(res);
      if (parsed?.order) {
        setCreatedOrder(parsed.order);
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `Order ${parsed.order.orderId} created from OrderForm for ${parsed.order.customerName} ($${Number(parsed.order.totalUsd).toFixed(2)}).`,
            },
          ],
        });
      } else {
        setToolError("Order submitted, but receipt could not be parsed.");
      }
    } catch (err) {
      setToolError(
        err instanceof Error ? err.message : "Failed to submit order.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (customers.length === 0 || products.length === 0) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-banner sr-banner--info">
          No customers or active products exist yet for{" "}
          <strong>{payload.orgName ?? "your company"}</strong>. Seed or add
          catalog data before creating orders.
        </div>
      </div>
    );
  }

  return (
    <div
      className="sr-shell"
      style={{
        ...safeAreaStyle,
        opacity: superseded ? 0.5 : 1,
        pointerEvents: superseded ? "none" : "auto",
      }}
    >
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName
              ? `${payload.orgName} — New Sales Order`
              : "New Sales Order"}
          </h2>
          <p className="sr-sub">
            Submits directly via <code>create_order</code> in one Postgres
            transaction
          </p>
        </div>
        <span className="sr-pill">{payload.currency ?? "USD"}</span>
      </div>

      {toolError && <div className="sr-banner sr-banner--error">{toolError}</div>}

      {createdOrder ? (
        <div className="sr-banner sr-banner--success">
          <div>
            <strong>Order Created: {createdOrder.orderId}</strong>
          </div>
          <div style={{ marginTop: 4 }}>
            Customer: {createdOrder.customerName} · Date: {createdOrder.orderDate}{" "}
            · Status: {createdOrder.status} · Total: $
            {Number(createdOrder.totalUsd).toFixed(2)}
          </div>
          <div className="sr-tabs" style={{ marginTop: 10, marginBottom: 0 }}>
            <button
              type="button"
              className="sr-btn sr-btn--primary"
              onClick={() =>
                void app?.sendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `I just created order ${createdOrder.orderId} for ${createdOrder.customerName} ($${Number(createdOrder.totalUsd).toFixed(2)}). Please confirm it.`,
                    },
                  ],
                })
              }
            >
              Confirm in Chat
            </button>
            <button
              type="button"
              className="sr-btn"
              onClick={() => setCreatedOrder(null)}
            >
              Create Another Order
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="sr-field">
            <label htmlFor="customer-select">Customer</label>
            <select
              id="customer-select"
              className="sr-select"
              value={customerId}
              disabled={submitting}
              onChange={(e) => setCustomerId(e.target.value)}
            >
              {customers.map((c) => (
                <option key={c.customerId} value={c.customerId}>
                  {c.customerName} ({c.city})
                </option>
              ))}
            </select>
          </div>

          <div className="sr-grid-2">
            <div className="sr-field">
              <label htmlFor="order-date">Order Date</label>
              <input
                id="order-date"
                type="date"
                className="sr-input"
                value={orderDate}
                disabled={submitting}
                onChange={(e) => setOrderDate(e.target.value)}
                required
              />
            </div>

            <div className="sr-field">
              <label htmlFor="order-status">Initial Status</label>
              <select
                id="order-status"
                className="sr-select"
                value={status}
                disabled={submitting}
                onChange={(e) =>
                  setStatus(e.target.value === "paid" ? "paid" : "pending")
                }
              >
                <option value="pending">pending</option>
                <option value="paid">paid</option>
              </select>
            </div>
          </div>

          <div className="sr-field">
            <label>Line Items</label>
            {lines.map((line, index) => (
              <div key={index} className="sr-item-row">
                <select
                  aria-label={`Product line ${index + 1}`}
                  className="sr-select"
                  value={line.productId}
                  disabled={submitting}
                  onChange={(e) => {
                    const next = [...lines];
                    next[index] = {
                      ...line,
                      productId: e.target.value,
                    };
                    setLines(next);
                  }}
                >
                  {products.map((p) => (
                    <option key={p.productId} value={p.productId}>
                      {p.productName} — ${p.priceUsd.toFixed(2)} ({p.sku})
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Quantity line ${index + 1}`}
                  type="number"
                  min={1}
                  max={10000}
                  className="sr-input"
                  value={line.quantity}
                  disabled={submitting}
                  onChange={(e) => {
                    const next = [...lines];
                    next[index] = {
                      ...line,
                      quantity: Math.max(1, Number(e.target.value) || 1),
                    };
                    setLines(next);
                  }}
                />
                <button
                  type="button"
                  className="sr-btn"
                  disabled={submitting || lines.length <= 1}
                  onClick={() =>
                    setLines(lines.filter((_, rowIdx) => rowIdx !== index))
                  }
                >
                  Remove
                </button>
              </div>
            ))}
            <div>
              <button
                type="button"
                className="sr-btn"
                disabled={submitting || lines.length >= products.length}
                onClick={() => {
                  const used = new Set(lines.map((l) => l.productId));
                  const nextProduct =
                    products.find((p) => !used.has(p.productId)) ?? products[0]!;
                  setLines([
                    ...lines,
                    { productId: nextProduct.productId, quantity: 1 },
                  ]);
                }}
              >
                + Add Line Item
              </button>
            </div>
          </div>

          <div className="sr-footer">
            <div>
              <strong>Estimated Total: ${estimatedTotal.toFixed(2)}</strong>
            </div>
            <button
              type="submit"
              className="sr-btn sr-btn--primary"
              disabled={submitting}
            >
              {submitting ? "Submitting…" : "Create Order"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
