import { useEffect, useState } from "react";
import { StatusBadge } from "../shared/components";
import { extractToolError, useStockroomApp } from "../shared/useStockroomApp";

interface SupplierOpt {
  supplierId: string;
  supplierName: string;
  paymentTerms: string;
}

interface ProductOpt {
  productId: string;
  sku: string;
  productName: string;
  supplierId: string;
  unitCostUsd: number;
  onHandQty: number;
  reorderPoint: number;
  suggestedQty: number;
  belowReorder: boolean;
}

interface ReorderFormPayload extends Record<string, unknown> {
  orgName: string;
  currency: string;
  poApprovalThresholdUsd: number;
  preferredSupplierId: string | null;
  suppliers: SupplierOpt[];
  products: ProductOpt[];
}

export function ReorderForm() {
  const { app, payload, toolError, connectionError, isConnected, safeAreaStyle } =
    useStockroomApp<ReorderFormPayload>("stockroom-reorder-form", "1.0.0");

  const [supplierId, setSupplierId] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number }>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!payload) return;
    const defaultSup = payload.preferredSupplierId ?? payload.suppliers[0]?.supplierId ?? "";
    setSupplierId(defaultSup);
    const matching = payload.products.filter((p) => p.supplierId === defaultSup);
    const low = matching.filter((p) => p.belowReorder);
    const initial = low.length > 0 ? low : matching.slice(0, 1);
    setLines(initial.map((p) => ({ productId: p.productId, quantity: p.suggestedQty })));
  }, [payload]);

  if (!payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-empty">
          {connectionError ? `Host error: ${connectionError.message}` : toolError ?? (isConnected ? "Loading reorder form..." : "Connecting...")}
        </div>
      </div>
    );
  }

  const activePayload = payload;
  const supProducts = activePayload.products.filter((p) => p.supplierId === supplierId);
  const prodById = new Map(activePayload.products.map((p) => [p.productId, p]));
  const estimatedUsd = lines.reduce((sum, l) => {
    const p = prodById.get(l.productId);
    return sum + (p ? p.unitCostUsd * l.quantity : 0);
  }, 0);
  const needsApproval = estimatedUsd > activePayload.poApprovalThresholdUsd;

  function onSupplierChange(nextSupId: string) {
    setSupplierId(nextSupId);
    const matching = activePayload.products.filter((p) => p.supplierId === nextSupId);
    const first = matching[0];
    setLines(first ? [{ productId: first.productId, quantity: first.suggestedQty }] : []);
  }

  async function submitPo(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !supplierId || lines.length === 0) return;
    setSubmitting(true);
    setResultMsg(null);
    try {
      const res = await app.callServerTool({
        name: "create_purchase_order",
        arguments: { supplierId, notes: notes.trim() || undefined, items: lines },
      });
      const err = extractToolError(res);
      setResultMsg(err ?? "Purchase order submitted! Check PurchaseOrderCard for status.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">{payload.orgName} — New Purchase Order</h2>
          <p className="sr-sub">
            Orders above ${payload.poApprovalThresholdUsd.toFixed(2)} trigger manager approval Workflow
          </p>
        </div>
        <StatusBadge
          tone={needsApproval ? "warn" : "success"}
          text={needsApproval ? "Needs Approval" : "Auto-Approved"}
        />
      </div>

      <form onSubmit={(e) => void submitPo(e)} style={{ display: "grid", gap: 10 }}>
        <div>
          <label className="sr-label" htmlFor="sup-select">Supplier</label>
          <select
            id="sup-select"
            className="sr-select"
            value={supplierId}
            onChange={(e) => onSupplierChange(e.target.value)}
          >
            {payload.suppliers.map((s) => (
              <option key={s.supplierId} value={s.supplierId}>
                {s.supplierName} ({s.paymentTerms})
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: "grid", gap: 6 }}>
          <div className="sr-label">Order Lines</div>
          {lines.map((line, idx) => (
            <div key={idx} style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <select
                className="sr-select"
                style={{ flex: 2 }}
                value={line.productId}
                onChange={(e) => {
                  const next = [...lines];
                  next[idx] = { ...line, productId: e.target.value };
                  setLines(next);
                }}
              >
                {supProducts.map((p) => (
                  <option key={p.productId} value={p.productId}>
                    {p.productName} ({p.sku}) — ${p.unitCostUsd.toFixed(2)} [Stock: {p.onHandQty}]
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                className="sr-input"
                style={{ width: 84 }}
                value={line.quantity}
                onChange={(e) => {
                  const next = [...lines];
                  next[idx] = { ...line, quantity: Math.max(1, Number(e.target.value) || 1) };
                  setLines(next);
                }}
              />
              <button
                type="button"
                className="sr-btn"
                onClick={() => setLines(lines.filter((_, i) => i !== idx))}
              >
                Remove
              </button>
            </div>
          ))}
          {supProducts.length > 0 ? (
            <button
              type="button"
              className="sr-btn"
              style={{ justifySelf: "start" }}
              onClick={() => {
                const first = supProducts[0]!;
                setLines([...lines, { productId: first.productId, quantity: first.suggestedQty }]);
              }}
            >
              + Add Line
            </button>
          ) : null}
        </div>

        <div>
          <label className="sr-label" htmlFor="po-notes">Notes (optional)</label>
          <input
            id="po-notes"
            className="sr-input"
            placeholder="Delivery dock instructions or urgency note"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>

        <div className="sr-header" style={{ marginBottom: 0 }}>
          <strong>Estimated Total: ${estimatedUsd.toFixed(2)} {payload.currency}</strong>
          <button
            type="submit"
            className="sr-btn sr-btn--primary"
            disabled={submitting || lines.length === 0}
          >
            {submitting ? "Submitting..." : "Submit Purchase Order"}
          </button>
        </div>

        {resultMsg ? <div className="sr-sub">{resultMsg}</div> : null}
      </form>
    </div>
  );
}
