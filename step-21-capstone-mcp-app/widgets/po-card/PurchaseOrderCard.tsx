import { useState } from "react";
import { KpiCard, KpiGrid, StatusBadge } from "../shared/components";
import { extractToolError, extractToolPayload, useStockroomApp } from "../shared/useStockroomApp";

interface PoLine {
  lineNum: number;
  productId: string;
  sku: string;
  productName: string;
  qtyOrdered: number;
  unitCostUsd: number;
  lineTotalUsd: number;
  qtyReceived: number;
}

interface PurchaseOrder {
  poId: string;
  supplierName: string;
  paymentTerms: string;
  leadTimeDays: number;
  status: "pending_approval" | "approved" | "rejected" | "received" | "cancelled";
  totalUsd: number;
  notes: string;
  workflowInstanceId: string | null;
  reminderSentAt: string | null;
  createdAt: string;
  lines: PoLine[];
}

interface PoCardPayload extends Record<string, unknown> {
  orgName?: string;
  purchaseOrder?: PurchaseOrder;
  requiresConfirmation?: boolean;
  tool?: string;
  action?: string;
  expectedConfirmText?: string;
  instructions?: string;
}

function statusTone(status: PurchaseOrder["status"]): "neutral" | "success" | "warn" | "danger" {
  if (status === "received" || status === "approved") return "success";
  if (status === "pending_approval") return "warn";
  return "danger";
}

export function PurchaseOrderCard() {
  const { app, payload, toolError, connectionError, isConnected, safeAreaStyle, setPayload } =
    useStockroomApp<PoCardPayload>("stockroom-po-card", "1.0.0");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  if (payload?.requiresConfirmation) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Manager Confirmation Required</h2>
            <p className="sr-sub">{payload.action ?? "Explicit approval confirmation needed before proceeding."}</p>
          </div>
          <StatusBadge tone="warn" text="Awaiting Confirmation" />
        </div>
        {payload.expectedConfirmText ? (
          <div className="sr-sub">
            Reply in chat with phrase: <strong>{payload.expectedConfirmText}</strong>
          </div>
        ) : null}
      </div>
    );
  }

  if (!payload?.purchaseOrder) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-empty">
          {connectionError ? `Host error: ${connectionError.message}` : toolError ?? (isConnected ? "Loading purchase order..." : "Connecting...")}
        </div>
      </div>
    );
  }

  const po = payload.purchaseOrder;

  async function refreshPo() {
    if (!app) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await app.callServerTool({
        name: "get_purchase_order",
        arguments: { poId: po.poId },
      });
      const err = extractToolError(res);
      if (err) setStatusMsg(err);
      else {
        const next = extractToolPayload<PoCardPayload>(res);
        if (next) setPayload(next);
      }
    } finally {
      setBusy(false);
    }
  }

  async function receiveDelivery() {
    if (!app) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await app.callServerTool({
        name: "receive_po_delivery",
        arguments: { poId: po.poId, note: "Received via PurchaseOrderCard" },
      });
      const err = extractToolError(res);
      if (err) {
        setStatusMsg(err);
      } else {
        await refreshPo();
        setStatusMsg("Delivery recorded and stock_movements ledger updated!");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">PO {po.poId} — {po.supplierName}</h2>
          <p className="sr-sub">
            {po.paymentTerms} · Lead time {po.leadTimeDays}d
            {po.workflowInstanceId ? ` · Workflow ${po.workflowInstanceId.slice(0, 10)}` : ""}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <StatusBadge tone={statusTone(po.status)} text={po.status.replace("_", " ")} />
          <button type="button" className="sr-btn" disabled={busy} onClick={() => void refreshPo()}>
            Refresh
          </button>
        </div>
      </div>

      <KpiGrid>
        <KpiCard label="PO Total" value={`$${po.totalUsd.toFixed(2)}`} />
        <KpiCard label="Line Items" value={po.lines.length} />
        <KpiCard
          label="Delivery Reminder"
          value={po.reminderSentAt ? "Overdue Flagged" : "On Schedule"}
        />
      </KpiGrid>

      {po.notes ? <p className="sr-sub" style={{ marginBottom: 8 }}>Notes: {po.notes}</p> : null}
      {statusMsg ? <p className="sr-sub" style={{ marginBottom: 8 }}>{statusMsg}</p> : null}

      <div className="sr-table-wrap">
        <table className="sr-table">
          <thead>
            <tr>
              <th>#</th>
              <th>SKU / Product</th>
              <th>Ordered</th>
              <th>Received</th>
              <th>Unit Cost</th>
              <th>Line Total</th>
            </tr>
          </thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.lineNum}>
                <td>{l.lineNum}</td>
                <td>
                  <div style={{ fontWeight: 600 }}>{l.productName}</div>
                  <div className="sr-sub">{l.sku}</div>
                </td>
                <td>{l.qtyOrdered}</td>
                <td>{l.qtyReceived}</td>
                <td>${l.unitCostUsd.toFixed(2)}</td>
                <td>${l.lineTotalUsd.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {po.status === "approved" ? (
        <div style={{ marginTop: 10, display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="sr-btn sr-btn--primary"
            disabled={busy}
            onClick={() => void receiveDelivery()}
          >
            {busy ? "Recording..." : "Receive Delivery into Stock"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
