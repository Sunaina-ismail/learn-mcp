import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSql from "../../migrations/0001_init.sql?raw";
import { processInventoryImportBatchMessage } from "../../src/imports";
import {
  createPurchaseOrder,
  decidePurchaseOrder,
  getPurchaseOrder,
  listStock,
  listSuppliers,
  recordStockMovement,
} from "../../src/inventory";
import { searchSupplierPolicy } from "../../src/retrieval";
import { deterministicTestEmbed } from "../../src/embeddings";
import type { TenantContext } from "../../src/tenant";
import { getUserStateObjectName, getUserStateStub } from "../../src/user-state";

interface SupRow { org_id: string; supplier_id: string; supplier_name: string; payment_terms: string; lead_time_days: number; is_active: boolean; }
interface ProdRow { org_id: string; product_id: string; sku: string; product_name: string; category_name: string; unit_label: string; supplier_id: string; unit_cost_cents: number; reorder_point: number; reorder_qty: number; is_active: boolean; }
interface MovRow { org_id: string; movement_id: string; product_id: string; movement_type: string; delta_qty: number; }
interface PoRow { org_id: string; po_id: string; supplier_id: string; status: string; total_cents: number; notes: string; requested_by: string; approved_by: string | null; }
interface ImportRow { org_id: string; import_id: string; status: string; total_rows: number; applied_rows: number; failed_rows: number; error_summary: string; }

const dbStore = {
  suppliers: [] as SupRow[],
  products: [] as ProdRow[],
  movements: [] as MovRow[],
  pos: [] as PoRow[],
  imports: [] as ImportRow[],
  policyPassages: [] as Array<{ org_id: string; document_id: string; document_title: string; line: number; content: string; embedding: number[] }>,
};

vi.mock("pg", () => {
  class MockPgClient {
    private activeOrg = "";
    on() {}
    async connect() {}
    async end() {}
    async query(sql: string, params: unknown[] = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (q.includes("set_config('app.tenant_id'")) {
        this.activeOrg = String(params[0] ?? "");
        return { rows: [], rowCount: 1 };
      }

      const org = this.activeOrg;

      if (q.includes("FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2")) {
        const rows = dbStore.suppliers.filter((s) => s.org_id === org && s.supplier_id === String(params[1]));
        return { rows, rowCount: rows.length };
      }
      if (q.includes("FROM public.suppliers WHERE org_id = $1")) {
        const rows = dbStore.suppliers.filter((s) => s.org_id === org);
        return { rows: rows.map((r) => ({ ...r, contact_name: "", email: "", phone: "" })), rowCount: rows.length };
      }

      if (q.includes("FROM public.products p JOIN public.suppliers s")) {
        const rows = dbStore.products
          .filter((p) => p.org_id === org && p.is_active)
          .map((p) => {
            const sup = dbStore.suppliers.find((s) => s.org_id === org && s.supplier_id === p.supplier_id)!;
            const onHand = dbStore.movements
              .filter((m) => m.org_id === org && m.product_id === p.product_id)
              .reduce((sum, m) => sum + m.delta_qty, 0);
            return {
              ...p,
              supplier_name: sup.supplier_name,
              unit_cost_cents: String(p.unit_cost_cents),
              on_hand_qty: String(onHand),
            };
          });
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND product_id = $2")) {
        const rows = dbStore.products.filter((p) => p.org_id === org && p.product_id === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND product_id = ANY")) {
        const ids = (params[1] as string[]) ?? [];
        const rows = dbStore.products
          .filter((p) => p.org_id === org && ids.includes(p.product_id))
          .map((p) => ({ ...p, unit_cost_cents: String(p.unit_cost_cents) }));
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND sku = $2")) {
        const rows = dbStore.products.filter((p) => p.org_id === org && p.sku === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("INSERT INTO public.products")) {
        const reqOrg = String(params[0]);
        if (reqOrg !== org) throw Object.assign(new Error("RLS denied"), { code: "42501" });
        dbStore.products.push({
          org_id: reqOrg,
          product_id: String(params[1]),
          sku: String(params[2]),
          product_name: String(params[3]),
          category_name: "General",
          unit_label: "unit",
          supplier_id: String(params[4]),
          unit_cost_cents: Number(params[5]),
          reorder_point: Number(params[6]),
          reorder_qty: Number(params[7]),
          is_active: true,
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.startsWith("SELECT COALESCE(SUM(delta_qty), 0)")) {
        const onHand = dbStore.movements
          .filter((m) => m.org_id === org && m.product_id === String(params[1]))
          .reduce((sum, m) => sum + m.delta_qty, 0);
        return { rows: [{ on_hand: String(onHand) }], rowCount: 1 };
      }

      if (q.startsWith("INSERT INTO public.stock_movements")) {
        const reqOrg = String(params[0]);
        if (reqOrg !== org) throw Object.assign(new Error("RLS denied"), { code: "42501" });
        dbStore.movements.push({
          org_id: reqOrg,
          movement_id: String(params[1]),
          product_id: String(params[2]),
          movement_type: String(params[3] === "opening" ? "opening" : params[3]),
          delta_qty: Number(params[4] ?? params[3]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.purchase_orders po JOIN public.suppliers s")) {
        const po = dbStore.pos.find((p) => p.org_id === org && p.po_id === String(params[1]));
        if (!po) return { rows: [], rowCount: 0 };
        const sup = dbStore.suppliers.find((s) => s.org_id === org && s.supplier_id === po.supplier_id)!;
        return {
          rows: [{
            ...po,
            supplier_name: sup.supplier_name,
            payment_terms: sup.payment_terms,
            lead_time_days: sup.lead_time_days,
            total_cents: String(po.total_cents),
            workflow_instance_id: null,
            reminder_sent_at: null,
            created_at: new Date().toISOString(),
            approved_at: null,
            received_at: null,
          }],
          rowCount: 1,
        };
      }

      if (q.includes("FROM public.purchase_order_lines pol")) {
        return { rows: [], rowCount: 0 };
      }

      if (q.includes("FROM public.policy_passages pp")) {
        const rows = dbStore.policyPassages
          .filter((p) => p.org_id === org)
          .map((p) => ({ ...p, similarity: 0.91 }));
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("SELECT status FROM public.inventory_imports")) {
        const imp = dbStore.imports.find((i) => i.org_id === org && i.import_id === String(params[1]));
        return imp ? { rows: [{ status: imp.status }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (q.startsWith("UPDATE public.inventory_imports SET status = 'cancelled'")) {
        const imp = dbStore.imports.find((i) => i.org_id === org && i.import_id === String(params[1]));
        if (imp) {
          imp.status = "cancelled";
          imp.error_summary = "Cancelled: requester membership or role was revoked before processing.";
        }
        return { rows: [], rowCount: imp ? 1 : 0 };
      }

      if (q.startsWith("UPDATE public.inventory_imports SET applied_rows")) {
        const imp = dbStore.imports.find((i) => i.org_id === org && i.import_id === String(params[1]));
        if (imp) {
          imp.applied_rows += Number(params[2]);
          imp.failed_rows += Number(params[3]);
          imp.status = "completed";
        }
        return { rows: imp ? [imp] : [], rowCount: imp ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockPgClient };
});

const tenantA: TenantContext = {
  orgId: "org_alpha",
  orgName: "Al-Noor Kiryana",
  userId: "user_a_mgr",
  role: "owner",
  email: "owner@alnoor.pk",
  tier: "shared",
  requestId: "req_a1",
};

const tenantB: TenantContext = {
  orgId: "org_beta",
  orgName: "Crescent Mart",
  userId: "user_b_mgr",
  role: "owner",
  email: "owner@crescent.pk",
  tier: "shared",
  requestId: "req_b1",
};

const routerEnv = { APP_DATABASE_URL: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb" };

describe("Stockroom Inventory Cross-Tenant Isolation", () => {
  beforeAll(async () => {
    for (const stmt of initSql.split(/;\s*\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  });

  beforeEach(() => {
    dbStore.suppliers = [
      { org_id: "org_alpha", supplier_id: "sup_a", supplier_name: "Alpha Agro", payment_terms: "Net-15", lead_time_days: 3, is_active: true },
      { org_id: "org_beta", supplier_id: "sup_b", supplier_name: "Beta Depot", payment_terms: "COD", lead_time_days: 1, is_active: true },
    ];
    dbStore.products = [
      { org_id: "org_alpha", product_id: "prod_a", sku: "SKU-A1", product_name: "Alpha Oil", category_name: "Oils", unit_label: "bottle", supplier_id: "sup_a", unit_cost_cents: 300, reorder_point: 20, reorder_qty: 40, is_active: true },
      { org_id: "org_beta", product_id: "prod_b", sku: "SKU-B1", product_name: "Beta Sugar", category_name: "Staples", unit_label: "bag", supplier_id: "sup_b", unit_cost_cents: 500, reorder_point: 10, reorder_qty: 25, is_active: true },
    ];
    dbStore.movements = [
      { org_id: "org_alpha", movement_id: "m_a", product_id: "prod_a", movement_type: "opening", delta_qty: 12 },
      { org_id: "org_beta", movement_id: "m_b", product_id: "prod_b", movement_type: "opening", delta_qty: 30 },
    ];
    dbStore.pos = [
      { org_id: "org_alpha", po_id: "po_a_secret", supplier_id: "sup_a", status: "pending_approval", total_cents: 60000, notes: "Alpha secret PO", requested_by: "user_a_mgr", approved_by: null },
      { org_id: "org_beta", po_id: "po_b_secret", supplier_id: "sup_b", status: "pending_approval", total_cents: 75000, notes: "Beta secret PO", requested_by: "user_b_mgr", approved_by: null },
    ];
    dbStore.imports = [
      { org_id: "org_alpha", import_id: "imp_a_revoked", status: "queued", total_rows: 1, applied_rows: 0, failed_rows: 0, error_summary: "" },
    ];
    const [va, vb] = deterministicTestEmbed(["Alpha 48h refund policy", "Beta COD deposit policy"]);
    dbStore.policyPassages = [
      { org_id: "org_alpha", document_id: "returns.md", document_title: "Alpha", line: 1, content: "Alpha 48h refund policy", embedding: va! },
      { org_id: "org_beta", document_id: "returns.md", document_title: "Beta", line: 1, content: "Beta COD deposit policy", embedding: vb! },
    ];
  });

  it("blocks cross-company reads and mutations on suppliers, stock, POs, and pgvector policies", async () => {
    const supB = await listSuppliers(routerEnv, tenantB);
    expect(supB.suppliers.map((s) => s.supplierId)).toEqual(["sup_b"]);

    const stockA = await listStock(routerEnv, tenantA);
    expect(stockA.items.map((p) => p.productId)).toEqual(["prod_a"]);

    // Company A tries to adjust Company B's product stock
    const crossMov = await recordStockMovement(routerEnv, tenantA, {
      productId: "prod_b",
      movementType: "receipt",
      deltaQty: 5,
    });
    expect(crossMov.ok).toBe(false);

    // Company A tries to fetch or approve Company B's PO
    const crossPo = await getPurchaseOrder(routerEnv, tenantA, "po_b_secret");
    expect(crossPo.ok).toBe(false);
    const crossApprove = await decidePurchaseOrder(routerEnv, tenantA, "po_b_secret", "approved");
    expect(crossApprove.ok).toBe(false);

    // Company A tries to place a PO using Company B's supplierId
    const crossCreatePo = await createPurchaseOrder(routerEnv, tenantA, {
      supplierId: "sup_b",
      items: [{ productId: "prod_b", quantity: 5 }],
    });
    expect(crossCreatePo.ok).toBe(false);

    // Company B semantic policy query never returns Company A's passages
    const { routeForTenant } = await import("../../src/router");
    const polB = await routeForTenant(routerEnv, tenantB, (db) =>
      searchSupplierPolicy(db, tenantB.orgId, tenantB.orgName, "Alpha 48h refund policy", { mode: "test" }),
    );
    expect(polB.passages.every((p) => !p.content.includes("Alpha"))).toBe(true);
    const polA = await routeForTenant(routerEnv, tenantA, (db) =>
      searchSupplierPolicy(db, tenantA.orgId, tenantA.orgName, "COD deposit", { mode: "test" }),
    );
    expect(polA.passages.every((p) => p.content.includes("Alpha"))).toBe(true);
  });

  it("scopes UserState Durable Object PO drafts strictly by org:<orgId>:user:<userId>", async () => {
    expect(getUserStateObjectName(tenantA)).toBe("org:org_alpha:user:user_a_mgr");
    expect(getUserStateObjectName(tenantB)).toBe("org:org_beta:user:user_b_mgr");

    const stubA = getUserStateStub(env.USER_STATE, tenantA);
    const stubB = getUserStateStub(env.USER_STATE, tenantB);

    await stubA.addToDraft({
      orgId: tenantA.orgId,
      userId: tenantA.userId,
      supplierId: "sup_a",
      items: [{ productId: "prod_a", quantity: 10 }],
    });

    const draftA = await stubA.getDraft();
    const draftB = await stubB.getDraft();
    expect(draftA?.items).toEqual([{ productId: "prod_a", quantity: 10 }]);
    expect(draftB).toBeNull();
  });

  it("cancels a queued bulk inventory import when the requester is removed from D1 before batch runs", async () => {
    await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u_revoked', 'Revoked', 'revoked@alnoor.pk', 1, '2026-12-01', '2026-12-01')`).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org_alpha', 'Al-Noor Kiryana', 'alnoor', '2026-12-01')`).run();
    // Intentionally NOT a member in `member` table (removed before queue ran).

    const res = await processInventoryImportBatchMessage({
      d1: env.DB,
      routerEnv,
      message: {
        kind: "bulk_inventory_import_batch",
        envelope: { orgId: "org_alpha", userId: "u_revoked", requestId: "req_imp_1" },
        importId: "imp_a_revoked",
        batchIndex: 0,
        totalBatches: 1,
        rows: [{ rowNum: 2, rawLine: "SKU-NEW,Test Flour,sup_a,4.50,10,20,30" }],
      },
    });

    expect(res.skippedCancelled).toBe(true);
    expect(dbStore.products.some((p) => p.sku === "SKU-NEW")).toBe(false);
    expect(dbStore.imports[0]?.status).toBe("cancelled");
  });
});
