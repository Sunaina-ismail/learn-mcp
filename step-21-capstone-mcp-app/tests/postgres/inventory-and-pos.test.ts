import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCompanySettings, updateCompanySettings } from "../../src/company";
import {
  createProduct,
  createPurchaseOrder,
  createSupplier,
  decidePurchaseOrder,
  ensureCompanyStarterInventory,
  getInventoryDashboard,
  getPurchaseOrder,
  listPurchaseOrders,
  listStock,
  listSuppliers,
  openReorderFormData,
  receivePoDelivery,
  recordStockMovement,
} from "../../src/inventory";
import type { TenantContext } from "../../src/tenant";
import { createRealPostgresHarness, type RealPostgresHarness } from "./pg-harness";

describe("Real PostgreSQL Inventory, PO Lifecycle & Cross-Tenant Tool Isolation", () => {
  let pg: RealPostgresHarness;
  const suffix = Date.now().toString(36);
  const orgA = `org_inv_a_${suffix}`;
  const orgB = `org_inv_b_${suffix}`;

  const ownerA: TenantContext = {
    orgId: orgA,
    orgName: "Ismail Boot House",
    userId: "usr_a_owner",
    role: "owner",
    email: "owner@ismailboot.pk",
    tier: "shared",
    requestId: "req_inv_a1",
  };

  const staffA: TenantContext = {
    orgId: orgA,
    orgName: "Ismail Boot House",
    userId: "usr_a_staff",
    role: "member",
    email: "staff@ismailboot.pk",
    tier: "shared",
    requestId: "req_inv_a2",
  };

  const ownerB: TenantContext = {
    orgId: orgB,
    orgName: "Crescent Wholesale",
    userId: "usr_b_owner",
    role: "owner",
    email: "owner@crescent.pk",
    tier: "shared",
    requestId: "req_inv_b1",
  };

  beforeAll(async () => {
    pg = await createRealPostgresHarness();
    await ensureCompanyStarterInventory(pg.routerEnv, { orgId: orgA, orgName: ownerA.orgName }, { mode: "test" });
    await ensureCompanyStarterInventory(pg.routerEnv, { orgId: orgB, orgName: ownerB.orgName }, { mode: "test" });
  });

  afterAll(async () => {
    await pg.cleanupOrgs([orgA, orgB]);
    await pg.close();
  });

  it("isolates suppliers, SKUs, and company settings per tenant and enforces manager role", async () => {
    const supRes = await createSupplier(pg.routerEnv, ownerB, {
      supplierName: "Ravi Leather Works",
      paymentTerms: "Net-30",
      leadTimeDays: 4,
    });
    expect(supRes.ok).toBe(true);
    if (!supRes.ok) throw new Error(supRes.error);

    const supIdB = supRes.supplier.supplierId;
    const prodRes = await createProduct(pg.routerEnv, ownerB, {
      sku: "SHOE-LOAFER-42",
      productName: "Classic Leather Loafer 42",
      supplierId: supIdB,
      unitCostUsd: 24.5,
      reorderPoint: 8,
      reorderQty: 20,
      openingQty: 14,
    });
    expect(prodRes.ok).toBe(true);
    if (!prodRes.ok) throw new Error(prodRes.error);

    // Company A cannot see Company B's new supplier or SKU
    const listSupA = await listSuppliers(pg.routerEnv, ownerA);
    expect(listSupA.suppliers.some((s) => s.supplierId === supIdB)).toBe(false);

    const stockA = await listStock(pg.routerEnv, ownerA, {});
    expect(stockA.items.some((p) => p.productId === prodRes.product.productId)).toBe(false);

    // Company A tries to link a new product or PO to Company B's supplier -> indistinguishable "not found"
    const crossProd = await createProduct(pg.routerEnv, ownerA, {
      sku: "HIJACK-1",
      productName: "Hijack Item",
      supplierId: supIdB,
      unitCostUsd: 10,
    });
    expect(crossProd.ok).toBe(false);
    if (!crossProd.ok) expect(crossProd.error).toMatch(/not found/i);

    // Staff cannot mutate suppliers, SKUs, or company settings
    const staffSup = await createSupplier(pg.routerEnv, staffA, { supplierName: "Unauthorized" });
    expect(staffSup).toMatchObject({ ok: false });
    if (!staffSup.ok) expect(staffSup.error).toMatch(/403 Forbidden/i);

    const staffSettings = await updateCompanySettings(pg.routerEnv, staffA, { poApprovalThresholdUsd: 9000 });
    expect(staffSettings).toMatchObject({ ok: false });
    if (!staffSettings.ok) expect(staffSettings.error).toMatch(/403 Forbidden/i);

    // Owner updates Company B's settings without affecting Company A
    await updateCompanySettings(pg.routerEnv, ownerB, { currency: "PKR", poApprovalThresholdUsd: 1000 });
    const settingsA = await getCompanySettings(pg.routerEnv, ownerA);
    const settingsB = await getCompanySettings(pg.routerEnv, ownerB);
    expect(settingsA.currency).toBe("USD");
    expect(settingsA.poApprovalThresholdUsd).toBe(500);
    expect(settingsB.currency).toBe("PKR");
    expect(settingsB.poApprovalThresholdUsd).toBe(1000);
  });

  it("enforces ledger invariants (no negative stock, receipt/sale sign) and full PO approval -> delivery receipt flow", async () => {
    const reorder = await openReorderFormData(pg.routerEnv, ownerA);
    expect(reorder.suppliers.length).toBeGreaterThanOrEqual(3);

    // Prevent negative stock in real Postgres ledger
    const overdraw = await recordStockMovement(pg.routerEnv, ownerA, {
      productId: "prod_rice",
      movementType: "sale",
      deltaQty: -9999,
    });
    expect(overdraw.ok).toBe(false);
    if (!overdraw.ok) expect(overdraw.error).toMatch(/Insufficient stock/i);

    // High-value PO (> $500) enters pending_approval; staff cannot approve; manager approves & receives into stock
    const beforeStock = await listStock(pg.routerEnv, ownerA, { search: "SKU-RICE-5KG" });
    const qtyBefore = beforeStock.items[0]!.onHandQty;

    const poRes = await createPurchaseOrder(pg.routerEnv, staffA, {
      supplierId: "sup_indus",
      notes: "Urgent weekend stock",
      items: [{ productId: "prod_rice", quantity: 60 }], // 60 * $9.50 = $570 > $500
    });
    expect(poRes.ok).toBe(true);
    if (!poRes.ok) throw new Error(poRes.error);
    expect(poRes.requiresApproval).toBe(true);
    expect(poRes.purchaseOrder.status).toBe("pending_approval");
    const poId = poRes.purchaseOrder.poId;

    const staffApprove = await decidePurchaseOrder(pg.routerEnv, staffA, poId, "approved");
    expect(staffApprove.ok).toBe(false);
    if (!staffApprove.ok) expect(staffApprove.error).toMatch(/403 Forbidden/i);

    const mgrApprove = await decidePurchaseOrder(pg.routerEnv, ownerA, poId, "approved");
    expect(mgrApprove.ok).toBe(true);
    if (!mgrApprove.ok) throw new Error(mgrApprove.error);
    expect(mgrApprove.purchaseOrder.status).toBe("approved");

    const received = await receivePoDelivery(pg.routerEnv, staffA, poId, "All bags intact");
    expect(received.ok).toBe(true);
    if (!received.ok) throw new Error(received.error);
    expect(received.purchaseOrder.status).toBe("received");
    expect(received.purchaseOrder.lines[0]?.qtyReceived).toBe(60);

    // Double receive must be rejected atomically
    const doubleReceive = await receivePoDelivery(pg.routerEnv, staffA, poId);
    expect(doubleReceive.ok).toBe(false);

    const afterStock = await listStock(pg.routerEnv, ownerA, { search: "SKU-RICE-5KG" });
    expect(afterStock.items[0]!.onHandQty).toBe(qtyBefore + 60);

    // Cross-tenant PO access returns identical "not found" message to a nonexistent PO
    const crossPo = await getPurchaseOrder(pg.routerEnv, ownerB, poId);
    const missingPo = await getPurchaseOrder(pg.routerEnv, ownerB, "po_does_not_exist");
    expect(crossPo.ok).toBe(false);
    expect(missingPo.ok).toBe(false);
    if (!crossPo.ok && !missingPo.ok) {
      expect(crossPo.error.replace(poId, "ID")).toBe(missingPo.error.replace("po_does_not_exist", "ID"));
    }

    const crossDecide = await decidePurchaseOrder(pg.routerEnv, ownerB, poId, "approved");
    expect(crossDecide.ok).toBe(false);
    if (!crossDecide.ok) expect(crossDecide.error).toMatch(/not found/i);

    const listB = await listPurchaseOrders(pg.routerEnv, ownerB);
    expect(listB.purchaseOrders.some((p) => p.poId === poId)).toBe(false);

    const dashA = await getInventoryDashboard(pg.routerEnv, ownerA, 2);
    expect(dashA.totalSkus).toBeGreaterThanOrEqual(6);
    expect(dashA.draftItemCount).toBe(2);
  });
});
