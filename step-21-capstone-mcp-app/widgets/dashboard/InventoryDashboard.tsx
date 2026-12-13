import { useState } from "react";
import { BarRow, KpiCard, KpiGrid, Panel, StatusBadge } from "../shared/components";
import { extractToolError, extractToolPayload, useStockroomApp } from "../shared/useStockroomApp";

interface LowStockRow {
  productId: string;
  sku: string;
  productName: string;
  supplierId: string;
  onHandQty: number;
  reorderPoint: number;
}

interface TopSupplierRow {
  supplierId: string;
  supplierName: string;
  poCount: number;
  totalSpendUsd: number;
}

interface RecentImportRow {
  importId: string;
  status: string;
  appliedRows: number;
  failedRows: number;
}

interface DashboardPayload extends Record<string, unknown> {
  orgName: string;
  totalSkus: number;
  totalUnitsOnHand: number;
  totalStockValueUsd: number;
  lowStockCount: number;
  pendingApprovalCount: number;
  openPoCount: number;
  openPoSpendUsd: number;
  draftItemCount: number;
  lowStockItems: LowStockRow[];
  topSuppliers: TopSupplierRow[];
  recentImports: RecentImportRow[];
}

export function InventoryDashboard() {
  const { app, payload, toolError, connectionError, isConnected, safeAreaStyle, setPayload } =
    useStockroomApp<DashboardPayload>("stockroom-dashboard", "1.0.0");
  const [busy, setBusy] = useState(false);

  if (!payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-empty">
          {connectionError ? `Host error: ${connectionError.message}` : toolError ?? (isConnected ? "Loading inventory dashboard..." : "Connecting...")}
        </div>
      </div>
    );
  }

  const maxSpend = Math.max(1, ...payload.topSuppliers.map((s) => s.totalSpendUsd));

  async function refresh() {
    if (!app) return;
    setBusy(true);
    try {
      const res = await app.callServerTool({ name: "get_inventory_dashboard", arguments: {} });
      if (!extractToolError(res)) {
        const next = extractToolPayload<DashboardPayload>(res);
        if (next) setPayload(next);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">{payload.orgName} — Inventory KPI Dashboard</h2>
          <p className="sr-sub">Real-time ledger valuation, reorder alerts, PO queue & draft state</p>
        </div>
        <button type="button" className="sr-btn" disabled={busy} onClick={() => void refresh()}>
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      <KpiGrid>
        <KpiCard label="Stock Valuation" value={`$${payload.totalStockValueUsd.toFixed(2)}`} hint={`${payload.totalUnitsOnHand} units`} />
        <KpiCard label="Active SKUs" value={payload.totalSkus} />
        <KpiCard label="Low Stock Alerts" value={payload.lowStockCount} hint="At or below reorder pt" />
        <KpiCard label="Open POs" value={payload.openPoCount} hint={`${payload.pendingApprovalCount} awaiting manager`} />
        <KpiCard label="My PO Draft Items" value={payload.draftItemCount} hint="Durable Object state" />
      </KpiGrid>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10 }}>
        <Panel title="Low Stock Replenishment Alerts" subtitle={`${payload.lowStockCount} SKU(s) need reorder`}>
          {payload.lowStockItems.length === 0 ? (
            <div className="sr-sub">All SKUs are above reorder point.</div>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              {payload.lowStockItems.map((item) => (
                <div key={item.productId} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                  <span><strong>{item.productName}</strong> ({item.sku})</span>
                  <StatusBadge tone="warn" text={`${item.onHandQty}/${item.reorderPoint}`} />
                </div>
              ))}
            </div>
          )}
        </Panel>

        <Panel title="Supplier PO Spend (Non-Cancelled)" subtitle="Top 5 active suppliers">
          {payload.topSuppliers.map((sup) => (
            <BarRow
              key={sup.supplierId}
              label={`${sup.supplierName} (${sup.poCount} PO)`}
              amountLabel={`$${sup.totalSpendUsd.toFixed(2)}`}
              pct={(sup.totalSpendUsd / maxSpend) * 100}
            />
          ))}
        </Panel>
      </div>

      {payload.recentImports.length > 0 ? (
        <div style={{ marginTop: 10 }}>
          <Panel title="Recent Bulk CSV Imports (Queue)" subtitle="Processed asynchronously via INVENTORY_IMPORTS_QUEUE">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {payload.recentImports.map((imp) => (
                <StatusBadge
                  key={imp.importId}
                  tone={imp.failedRows > 0 ? "warn" : "success"}
                  text={`${imp.importId}: ${imp.status} (${imp.appliedRows} ok, ${imp.failedRows} err)`}
                />
              ))}
            </div>
          </Panel>
        </div>
      ) : null}
    </div>
  );
}
