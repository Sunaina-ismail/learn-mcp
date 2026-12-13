import { useState } from "react";
import { StatusBadge } from "../shared/components";
import { extractToolError, extractToolPayload, useStockroomApp } from "../shared/useStockroomApp";

interface StockItem {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  unitLabel: string;
  supplierId: string;
  supplierName: string;
  unitCostUsd: number;
  onHandQty: number;
  reorderPoint: number;
  reorderQty: number;
  belowReorder: boolean;
  stockValueUsd: number;
}

interface StockPayload extends Record<string, unknown> {
  orgName: string;
  totalSkus: number;
  lowStockCount: number;
  items: StockItem[];
}

export function StockTable() {
  const { app, payload, toolError, connectionError, isConnected, safeAreaStyle, setPayload } =
    useStockroomApp<StockPayload>("stockroom-stock-table", "1.0.0");
  const [lowOnly, setLowOnly] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  if (!payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-empty">
          {connectionError ? `Host error: ${connectionError.message}` : toolError ?? (isConnected ? "Loading stock levels..." : "Connecting to Stockroom Inventory...")}
        </div>
      </div>
    );
  }

  const visibleItems = lowOnly
    ? payload.items.filter((i) => i.belowReorder)
    : payload.items;
  const computedLowCount = payload.items.filter((i) => i.belowReorder).length;

  async function refreshStock() {
    if (!app) return;
    setBusyId("refresh");
    setActionMsg(null);
    try {
      const res = await app.callServerTool({ name: "list_stock", arguments: {} });
      const err = extractToolError(res);
      if (err) {
        setActionMsg(err);
      } else {
        const next = extractToolPayload<StockPayload>(res);
        if (next) setPayload(next);
      }
    } finally {
      setBusyId(null);
    }
  }

  async function quickAdjust(productId: string, deltaQty: number) {
    if (!app) return;
    setBusyId(productId);
    setActionMsg(null);
    try {
      const res = await app.callServerTool({
        name: "record_stock_movement",
        arguments: {
          productId,
          movementType: deltaQty > 0 ? "receipt" : "sale",
          deltaQty,
          note: "Quick count update from StockTable widget",
        },
      });
      const err = extractToolError(res);
      if (err) {
        setActionMsg(err);
      } else {
        await refreshStock();
      }
    } finally {
      setBusyId(null);
    }
  }

  async function openReorder(supplierId: string) {
    if (!app) return;
    setBusyId(`po:${supplierId}`);
    setActionMsg(null);
    try {
      await app.callServerTool({
        name: "open_reorder_form",
        arguments: { supplierId },
      });
      setActionMsg(`Prepared reorder context for supplier ${supplierId}. Use ReorderForm to submit PO.`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">{payload.orgName} — Live Stock Ledger</h2>
          <p className="sr-sub">
            {payload.totalSkus} SKUs · Derived from immutable stock_movements ledger
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <StatusBadge
            tone={computedLowCount > 0 ? "warn" : "success"}
            text={`${computedLowCount} low stock`}
          />
          <button
            className="sr-btn"
            type="button"
            disabled={busyId === "refresh"}
            onClick={() => void refreshStock()}
          >
            {busyId === "refresh" ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      <div className="sr-tabs">
        <button
          type="button"
          className={`sr-btn ${!lowOnly ? "sr-btn--active" : ""}`}
          onClick={() => setLowOnly(false)}
        >
          All SKUs ({payload.items.length})
        </button>
        <button
          type="button"
          className={`sr-btn ${lowOnly ? "sr-btn--active" : ""}`}
          onClick={() => setLowOnly(true)}
        >
          Below Reorder ({computedLowCount})
        </button>
      </div>

      {actionMsg ? <p className="sr-sub" style={{ marginBottom: 8 }}>{actionMsg}</p> : null}

      <div className="sr-table-wrap">
        <table className="sr-table">
          <thead>
            <tr>
              <th>SKU / Product</th>
              <th>Supplier</th>
              <th>On Hand</th>
              <th>Reorder Pt</th>
              <th>Unit Cost</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.map((item) => (
              <tr key={item.productId}>
                <td>
                  <div style={{ fontWeight: 600 }}>{item.productName}</div>
                  <div className="sr-sub">{item.sku} · {item.categoryName}</div>
                </td>
                <td>{item.supplierName}</td>
                <td style={{ fontWeight: 700 }}>
                  {item.onHandQty} {item.unitLabel}
                </td>
                <td>{item.reorderPoint}</td>
                <td>${item.unitCostUsd.toFixed(2)}</td>
                <td>
                  <StatusBadge
                    tone={item.belowReorder ? "warn" : "success"}
                    text={item.belowReorder ? "Low Stock" : "Healthy"}
                  />
                </td>
                <td>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={busyId === item.productId}
                      onClick={() => void quickAdjust(item.productId, -1)}
                    >
                      -1
                    </button>
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={busyId === item.productId}
                      onClick={() => void quickAdjust(item.productId, 5)}
                    >
                      +5
                    </button>
                    {item.belowReorder ? (
                      <button
                        type="button"
                        className="sr-btn sr-btn--primary"
                        disabled={busyId === `po:${item.supplierId}`}
                        onClick={() => void openReorder(item.supplierId)}
                      >
                        Reorder
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
            {visibleItems.length === 0 ? (
              <tr>
                <td colSpan={7} className="sr-empty">No matching items.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
