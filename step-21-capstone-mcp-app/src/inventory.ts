import {
  type EmbedOptions,
  embedTexts,
  splitPolicyPassages,
  toPgVectorLiteral,
} from "./embeddings";
import { isManagerOrOwner } from "./company";
import type { SqlExecutor } from "./db";
import { routeForTenant, type TenantRouterEnv } from "./router";
import { wrapUntrustedText } from "./security";
import type { TenantContext } from "./tenant";

export type MovementType = "opening" | "receipt" | "sale" | "adjustment" | "return";
export type PurchaseOrderStatus =
  | "pending_approval"
  | "approved"
  | "rejected"
  | "received"
  | "cancelled";

export interface SupplierSummary {
  supplierId: string;
  supplierName: string;
  contactName: string;
  email: string;
  phone: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
  isActive: boolean;
}

export interface StockItemSummary {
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

export interface PurchaseOrderLineDetail {
  lineNum: number;
  productId: string;
  sku: string;
  productName: string;
  qtyOrdered: number;
  unitCostUsd: number;
  lineTotalUsd: number;
  qtyReceived: number;
}

export interface PurchaseOrderDetail {
  poId: string;
  supplierId: string;
  supplierName: string;
  paymentTerms: string;
  leadTimeDays: number;
  status: PurchaseOrderStatus;
  totalUsd: number;
  notes: string;
  requestedBy: string;
  approvedBy: string | null;
  workflowInstanceId: string | null;
  reminderSentAt: string | null;
  createdAt: string;
  approvedAt: string | null;
  receivedAt: string | null;
  lines: PurchaseOrderLineDetail[];
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Seeds starter Stockroom Inventory suppliers, SKUs, immutable stock movements,
 * sample purchase orders, and supplier policy passages once for a newly created org.
 */
export async function ensureCompanyStarterInventory(
  routerEnv: TenantRouterEnv,
  org: { orgId: string; orgName: string },
  embedOptions: EmbedOptions,
): Promise<void> {
  const alreadySeeded = await routeForTenant(routerEnv, org, async (db) => {
    const existing = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.products WHERE org_id = $1`,
      [org.orgId],
    );
    if (Number(existing.rows[0]?.cnt ?? "0") > 0) return true;

    await db.query(
      `INSERT INTO public.tenants (org_id, company_name, tier) VALUES ($1, $2, 'shared') ON CONFLICT (org_id) DO NOTHING`,
      [org.orgId, org.orgName],
    );
    await db.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, po_approval_threshold_cents) VALUES ($1, 'USD', 1, 50000) ON CONFLICT (org_id) DO NOTHING`,
      [org.orgId],
    );

    const suppliers = [
      ["sup_indus", "Indus Agro Distributors", "Tariq Mahmood", "orders@indusagro.pk", "+92-300-555101", 3, "Net-15"],
      ["sup_mezan", "Mezan Foods & Oils", "Sadia Kamran", "supply@mezanfoods.pk", "+92-321-555202", 2, "Net-15"],
      ["sup_highland", "Highland Tea & Roasters", "Bilal Qureshi", "trade@highlandtea.pk", "+92-333-555303", 5, "Net-30"],
    ] as const;

    for (const [id, name, contact, email, phone, leadDays, terms] of suppliers) {
      await db.query(
        `INSERT INTO public.suppliers (org_id, supplier_id, supplier_name, contact_name, email, phone, lead_time_days, payment_terms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (org_id, supplier_id) DO NOTHING`,
        [org.orgId, id, name, contact, email, phone, leadDays, terms],
      );
    }

    const products = [
      ["prod_oil", "SKU-OIL-1L", "Sunflower Cooking Oil 1L", "Oils", "bottle", "sup_mezan", 280, 30, 60, 42, 24],
      ["prod_rice", "SKU-RICE-5KG", "Super Basmati Rice 5kg", "Grains", "bag", "sup_indus", 950, 20, 40, 35, 22],
      ["prod_ghee", "SKU-GHEE-2KG", "Pure Desi Ghee 2kg", "Dairy", "tin", "sup_mezan", 1850, 12, 24, 28, 10],
      ["prod_tea", "SKU-TEA-1KG", "Assam Black Tea 1kg", "Beverages", "pack", "sup_highland", 820, 18, 36, 20, 9],
      ["prod_atta", "SKU-ATTA-10KG", "Chakki Whole Wheat 10kg", "Grains", "sack", "sup_indus", 640, 25, 50, 70, 25],
      ["prod_sugar", "SKU-SUGAR-5KG", "Refined Cane Sugar 5kg", "Staples", "bag", "sup_indus", 520, 15, 30, 40, 12],
    ] as const;

    for (const [id, sku, name, cat, unit, supId, cost, rpt, rqty, openQty, soldQty] of products) {
      await db.query(
        `INSERT INTO public.products (org_id, product_id, sku, product_name, category_name, unit_label, supplier_id, unit_cost_cents, reorder_point, reorder_qty)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (org_id, product_id) DO NOTHING`,
        [org.orgId, id, sku, name, cat, unit, supId, cost, rpt, rqty],
      );
      await db.query(
        `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by)
         VALUES ($1, $2, $3, 'opening', $4, 'seed', 'starter', 'Initial opening count', 'system_init') ON CONFLICT (org_id, movement_id) DO NOTHING`,
        [org.orgId, `mov_${id}_open`, id, openQty],
      );
      await db.query(
        `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by)
         VALUES ($1, $2, $3, 'sale', $4, 'seed', 'starter', 'Recent store dispatches', 'system_init') ON CONFLICT (org_id, movement_id) DO NOTHING`,
        [org.orgId, `mov_${id}_sale`, id, -soldQty],
      );
    }

    await db.query(
      `INSERT INTO public.purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, requested_by)
       VALUES
         ($1, 'po_demo_1001', 'sup_indus', 'pending_approval', 57000, 'Weekend basmati & wheat replenishment', 'system_init'),
         ($1, 'po_demo_1000', 'sup_mezan', 'received', 27800, 'Delivered intact at receiving bay', 'system_init')
       ON CONFLICT (org_id, po_id) DO NOTHING`,
      [org.orgId],
    );
    await db.query(
      `INSERT INTO public.purchase_order_lines (org_id, po_id, line_num, product_id, qty_ordered, unit_cost_cents, qty_received)
       VALUES
         ($1, 'po_demo_1001', 1, 'prod_rice', 40, 950, 0),
         ($1, 'po_demo_1001', 2, 'prod_atta', 30, 640, 0),
         ($1, 'po_demo_1000', 1, 'prod_oil', 40, 280, 40),
         ($1, 'po_demo_1000', 2, 'prod_ghee', 9, 1850, 9)
       ON CONFLICT (org_id, po_id, line_num) DO NOTHING`,
      [org.orgId],
    );
    return false;
  });

  if (alreadySeeded) return;

  const docs = [
    {
      documentId: "returns-and-damage.md",
      title: "Returns & Damage Claims Policy",
      content: [
        "# Returns & Damage Claims Policy",
        "",
        "Damaged or leaking cooking oil tins reported with timestamped photos within 48 hours of delivery receive a 100% credit note from Indus Agro Distributors.",
        "Opened or broken inner retail seals are non-returnable unless a factory batch recall notice is issued by the manufacturer.",
        "High-value purchase orders above $500 (50,000 cents) require explicit manager sign-off before dispatch to the supplier.",
      ].join("\n"),
    },
  ];

  for (const doc of docs) {
    const passages = splitPolicyPassages(doc.content);
    const vectors = await embedTexts(passages.map((p) => p.content), embedOptions);
    await routeForTenant(routerEnv, org, async (db) => {
      await db.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, doc_type, source_hash, passage_count)
         VALUES ($1, $2, $3, 'supplier_policy', 'starter', $4) ON CONFLICT (org_id, document_id) DO NOTHING`,
        [org.orgId, doc.documentId, doc.title, passages.length],
      );
      for (let i = 0; i < passages.length; i++) {
        await db.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector(1024)) ON CONFLICT (org_id, document_id, line) DO NOTHING`,
          [org.orgId, doc.documentId, passages[i]!.line, passages[i]!.content, toPgVectorLiteral(vectors[i]!)],
        );
      }
    });
  }
}

export async function listSuppliers(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
): Promise<{ orgId: string; orgName: string; suppliers: SupplierSummary[] }> {
  const suppliers = await routeForTenant(routerEnv, tenant, async (db) => {
    const res = await db.query<{
      supplier_id: string;
      supplier_name: string;
      contact_name: string;
      email: string;
      phone: string;
      lead_time_days: number;
      payment_terms: string;
      notes: string;
      is_active: boolean;
    }>(
      `
      SELECT supplier_id, supplier_name, contact_name, email, phone, lead_time_days, payment_terms, notes, is_active
      FROM public.suppliers
      WHERE org_id = $1
      ORDER BY supplier_name ASC
      `,
      [tenant.orgId],
    );
    return res.rows.map((r) => ({
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      contactName: r.contact_name,
      email: r.email,
      phone: r.phone,
      leadTimeDays: Number(r.lead_time_days),
      paymentTerms: r.payment_terms,
      notes: r.notes ? wrapUntrustedText("supplier.notes", r.notes) : "",
      isActive: Boolean(r.is_active),
    }));
  });

  return { orgId: tenant.orgId, orgName: tenant.orgName, suppliers };
}

export async function createSupplier(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  input: {
    supplierId?: string;
    supplierName: string;
    contactName?: string;
    email?: string;
    phone?: string;
    leadTimeDays?: number;
    paymentTerms?: string;
    notes?: string;
  },
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can add suppliers. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  const supplierId = input.supplierId?.trim() || makeId("sup");
  const supplier = await routeForTenant(routerEnv, tenant, async (db) => {
    await db.query(
      `
      INSERT INTO public.suppliers (
        org_id, supplier_id, supplier_name, contact_name, email, phone, lead_time_days, payment_terms, notes
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (org_id, supplier_id) DO UPDATE SET
        supplier_name = EXCLUDED.supplier_name,
        contact_name = EXCLUDED.contact_name,
        email = EXCLUDED.email,
        phone = EXCLUDED.phone,
        lead_time_days = EXCLUDED.lead_time_days,
        payment_terms = EXCLUDED.payment_terms,
        notes = EXCLUDED.notes
      `,
      [
        tenant.orgId,
        supplierId,
        input.supplierName.trim(),
        input.contactName?.trim() ?? "",
        input.email?.trim() ?? "",
        input.phone?.trim() ?? "",
        input.leadTimeDays ?? 3,
        input.paymentTerms?.trim() || "Net-15",
        input.notes?.trim() ?? "",
      ],
    );

    return {
      supplierId,
      supplierName: input.supplierName.trim(),
      leadTimeDays: input.leadTimeDays ?? 3,
      paymentTerms: input.paymentTerms?.trim() || "Net-15",
    };
  });

  return { ok: true as const, supplier };
}

export async function createProduct(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  input: {
    sku: string;
    productName: string;
    categoryName?: string;
    unitLabel?: string;
    supplierId: string;
    unitCostUsd: number;
    reorderPoint?: number;
    reorderQty?: number;
    openingQty?: number;
    notes?: string;
  },
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can create products. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  const productId = makeId("prod");
  const sku = input.sku.trim().toUpperCase();
  const unitCostCents = Math.round(input.unitCostUsd * 100);
  const reorderPoint = input.reorderPoint ?? 10;
  const reorderQty = input.reorderQty ?? 25;

  return routeForTenant(routerEnv, tenant, async (db) => {
    const supCheck = await db.query<{ supplier_id: string }>(
      `SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
      [tenant.orgId, input.supplierId.trim()],
    );
    if (!supCheck.rows[0]) {
      return {
        ok: false as const,
        error: `Supplier "${input.supplierId}" not found in "${tenant.orgName}". Call list_suppliers first.`,
      };
    }

    await db.query(
      `
      INSERT INTO public.products (
        org_id, product_id, sku, product_name, category_name, unit_label, supplier_id, unit_cost_cents, reorder_point, reorder_qty, notes
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
        tenant.orgId,
        productId,
        sku,
        input.productName.trim(),
        input.categoryName?.trim() || "General",
        input.unitLabel?.trim() || "unit",
        input.supplierId.trim(),
        unitCostCents,
        reorderPoint,
        reorderQty,
        input.notes?.trim() ?? "",
      ],
    );

    if (input.openingQty && input.openingQty > 0) {
      await db.query(
        `
        INSERT INTO public.stock_movements (
          org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by
        )
        VALUES ($1, $2, $3, 'opening', $4, 'product_create', $3, 'Opening balance on SKU creation', $5)
        `,
        [tenant.orgId, makeId("mov"), productId, input.openingQty, tenant.userId],
      );
    }

    return {
      ok: true as const,
      product: {
        productId,
        sku,
        productName: input.productName.trim(),
        supplierId: input.supplierId.trim(),
        unitCostUsd: Number((unitCostCents / 100).toFixed(2)),
        reorderPoint,
        reorderQty,
        onHandQty: input.openingQty ?? 0,
      },
    };
  });
}

export async function queryStockItems(
  db: SqlExecutor,
  orgId: string,
  filters: { lowStockOnly?: boolean; supplierId?: string; search?: string } = {},
): Promise<StockItemSummary[]> {
  const params: unknown[] = [orgId];
  const whereClauses = [`p.org_id = $1`, `p.is_active = TRUE`];

  if (filters.supplierId?.trim()) {
    params.push(filters.supplierId.trim());
    whereClauses.push(`p.supplier_id = $${params.length}`);
  }
  if (filters.search?.trim()) {
    params.push(`%${filters.search.trim().toLowerCase()}%`);
    whereClauses.push(
      `(LOWER(p.sku) LIKE $${params.length} OR LOWER(p.product_name) LIKE $${params.length} OR LOWER(p.category_name) LIKE $${params.length})`,
    );
  }

  const res = await db.query<{
    product_id: string;
    sku: string;
    product_name: string;
    category_name: string;
    unit_label: string;
    supplier_id: string;
    supplier_name: string;
    unit_cost_cents: string;
    reorder_point: number;
    reorder_qty: number;
    on_hand_qty: string;
  }>(
    `
    SELECT
      p.product_id,
      p.sku,
      p.product_name,
      p.category_name,
      p.unit_label,
      p.supplier_id,
      s.supplier_name,
      p.unit_cost_cents::text AS unit_cost_cents,
      p.reorder_point,
      p.reorder_qty,
      COALESCE(SUM(sm.delta_qty), 0)::text AS on_hand_qty
    FROM public.products p
    JOIN public.suppliers s
      ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
    LEFT JOIN public.stock_movements sm
      ON sm.org_id = p.org_id AND sm.product_id = p.product_id
    WHERE ${whereClauses.join(" AND ")}
    GROUP BY
      p.product_id, p.sku, p.product_name, p.category_name, p.unit_label,
      p.supplier_id, s.supplier_name, p.unit_cost_cents, p.reorder_point, p.reorder_qty
    ORDER BY (COALESCE(SUM(sm.delta_qty), 0) <= p.reorder_point) DESC, p.product_name ASC
    `,
    params,
  );

  const mapped = res.rows.map((row) => {
    const onHandQty = Number(row.on_hand_qty);
    const reorderPoint = Number(row.reorder_point);
    const unitCostUsd = Number((Number(row.unit_cost_cents) / 100).toFixed(2));
    return {
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      categoryName: row.category_name,
      unitLabel: row.unit_label,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      unitCostUsd,
      onHandQty,
      reorderPoint,
      reorderQty: Number(row.reorder_qty),
      belowReorder: onHandQty <= reorderPoint,
      stockValueUsd: Number((onHandQty * unitCostUsd).toFixed(2)),
    };
  });

  return filters.lowStockOnly ? mapped.filter((item) => item.belowReorder) : mapped;
}

export async function listStock(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  filters: { lowStockOnly?: boolean; supplierId?: string; search?: string } = {},
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const allItems = await queryStockItems(db, tenant.orgId, {
      supplierId: filters.supplierId,
      search: filters.search,
    });
    const items = filters.lowStockOnly
      ? allItems.filter((item) => item.belowReorder)
      : allItems;
    const lowStockCount = items.filter((item) => item.belowReorder).length;
    const totalLowStockAcrossCatalog = allItems.filter((item) => item.belowReorder).length;

    return {
      orgId: tenant.orgId,
      orgName: tenant.orgName,
      totalSkus: items.length,
      lowStockCount,
      totalLowStockAcrossCatalog,
      items,
    };
  });
}

export async function recordStockMovement(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  input: {
    productId: string;
    movementType: MovementType;
    deltaQty: number;
    note?: string;
    referenceId?: string;
  },
) {
  if (!Number.isInteger(input.deltaQty) || input.deltaQty === 0) {
    return {
      ok: false as const,
      error: "deltaQty must be a non-zero integer (positive for stock in, negative for stock out).",
    };
  }
  if (input.movementType === "receipt" && input.deltaQty < 0) {
    return {
      ok: false as const,
      error: "movementType 'receipt' requires a positive deltaQty. Use 'sale' or 'adjustment' for stock reductions.",
    };
  }
  if (input.movementType === "sale" && input.deltaQty > 0) {
    return {
      ok: false as const,
      error: "movementType 'sale' requires a negative deltaQty (e.g. -5).",
    };
  }

  return routeForTenant(routerEnv, tenant, async (db) => {
    const prodRes = await db.query<{
      product_id: string;
      sku: string;
      product_name: string;
      reorder_point: number;
    }>(
      `SELECT product_id, sku, product_name, reorder_point FROM public.products WHERE org_id = $1 AND product_id = $2 FOR UPDATE`,
      [tenant.orgId, input.productId.trim()],
    );
    const product = prodRes.rows[0];
    if (!product) {
      return {
        ok: false as const,
        error: `Product "${input.productId}" not found in "${tenant.orgName}". Call list_stock to inspect valid SKUs.`,
      };
    }

    const balRes = await db.query<{ on_hand: string }>(
      `SELECT COALESCE(SUM(delta_qty), 0)::text AS on_hand FROM public.stock_movements WHERE org_id = $1 AND product_id = $2`,
      [tenant.orgId, product.product_id],
    );
    const currentOnHand = Number(balRes.rows[0]?.on_hand ?? "0");
    const nextOnHand = currentOnHand + input.deltaQty;
    if (nextOnHand < 0) {
      return {
        ok: false as const,
        error: `Insufficient stock for ${product.sku} (${product.product_name}): current on-hand is ${currentOnHand}, cannot apply delta ${input.deltaQty}.`,
      };
    }

    const movementId = makeId("mov");
    await db.query(
      `
      INSERT INTO public.stock_movements (
        org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by
      )
      VALUES ($1, $2, $3, $4, $5, 'manual', $6, $7, $8)
      `,
      [
        tenant.orgId,
        movementId,
        product.product_id,
        input.movementType,
        input.deltaQty,
        input.referenceId?.trim() ?? "",
        input.note?.trim() ?? "",
        tenant.userId,
      ],
    );

    return {
      ok: true as const,
      movement: {
        movementId,
        productId: product.product_id,
        sku: product.sku,
        productName: product.product_name,
        movementType: input.movementType,
        deltaQty: input.deltaQty,
        previousOnHand: currentOnHand,
        newOnHand: nextOnHand,
        belowReorder: nextOnHand <= Number(product.reorder_point),
      },
    };
  });
}

export async function openReorderFormData(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  preferredSupplierId?: string,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const supRes = await db.query<{ supplier_id: string; supplier_name: string; payment_terms: string }>(
      `SELECT supplier_id, supplier_name, payment_terms FROM public.suppliers WHERE org_id = $1 AND is_active = TRUE ORDER BY supplier_name ASC`,
      [tenant.orgId],
    );
    const items = await queryStockItems(db, tenant.orgId, {});
    const settingsRes = await db.query<{ currency: string; po_approval_threshold_cents: string }>(
      `SELECT currency, po_approval_threshold_cents::text AS po_approval_threshold_cents FROM public.company_settings WHERE org_id = $1 LIMIT 1`,
      [tenant.orgId],
    );
    const currency = settingsRes.rows[0]?.currency ?? "USD";
    const thresholdUsd = Number(
      (Number(settingsRes.rows[0]?.po_approval_threshold_cents ?? "50000") / 100).toFixed(2),
    );

    return {
      orgId: tenant.orgId,
      orgName: tenant.orgName,
      currency,
      poApprovalThresholdUsd: thresholdUsd,
      preferredSupplierId: preferredSupplierId ?? supRes.rows[0]?.supplier_id ?? null,
      suppliers: supRes.rows.map((s) => ({
        supplierId: s.supplier_id,
        supplierName: s.supplier_name,
        paymentTerms: s.payment_terms,
      })),
      products: items.map((p) => ({
        productId: p.productId,
        sku: p.sku,
        productName: p.productName,
        supplierId: p.supplierId,
        unitCostUsd: p.unitCostUsd,
        onHandQty: p.onHandQty,
        reorderPoint: p.reorderPoint,
        suggestedQty: p.belowReorder ? p.reorderQty : 10,
        belowReorder: p.belowReorder,
      })),
    };
  });
}

export async function createPurchaseOrder(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  input: {
    supplierId: string;
    notes?: string;
    items: Array<{ productId: string; quantity: number }>;
  },
) {
  if (input.items.length === 0) {
    return { ok: false as const, error: "Provide at least one product line item to create a purchase order." };
  }

  return routeForTenant(routerEnv, tenant, async (db) => {
    const supRes = await db.query<{
      supplier_id: string;
      supplier_name: string;
      payment_terms: string;
      lead_time_days: number;
    }>(
      `SELECT supplier_id, supplier_name, payment_terms, lead_time_days FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
      [tenant.orgId, input.supplierId.trim()],
    );
    const supplier = supRes.rows[0];
    if (!supplier) {
      return {
        ok: false as const,
        error: `Supplier "${input.supplierId}" not found in "${tenant.orgName}".`,
      };
    }

    const merged = new Map<string, number>();
    for (const item of input.items) {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        return { ok: false as const, error: `Quantity for "${item.productId}" must be a positive integer.` };
      }
      merged.set(item.productId.trim(), (merged.get(item.productId.trim()) ?? 0) + item.quantity);
    }

    const prodIds = [...merged.keys()];
    const prodRes = await db.query<{
      product_id: string;
      sku: string;
      product_name: string;
      supplier_id: string;
      unit_cost_cents: string;
    }>(
      `SELECT product_id, sku, product_name, supplier_id, unit_cost_cents::text AS unit_cost_cents
       FROM public.products
       WHERE org_id = $1 AND product_id = ANY($2::text[])`,
      [tenant.orgId, prodIds],
    );
    const prodMap = new Map(prodRes.rows.map((r) => [r.product_id, r]));
    for (const pid of prodIds) {
      const p = prodMap.get(pid);
      if (!p) {
        return { ok: false as const, error: `Product "${pid}" not found in "${tenant.orgName}".` };
      }
      if (p.supplier_id !== supplier.supplier_id) {
        return {
          ok: false as const,
          error: `Product "${p.sku}" belongs to supplier "${p.supplier_id}", not "${supplier.supplier_id}". Group lines by supplier.`,
        };
      }
    }

    let totalCents = 0;
    const lines: Array<{
      lineNum: number;
      productId: string;
      sku: string;
      productName: string;
      qtyOrdered: number;
      unitCostCents: number;
    }> = [];

    let lineNum = 1;
    for (const [pid, qty] of merged.entries()) {
      const p = prodMap.get(pid)!;
      const costCents = Number(p.unit_cost_cents);
      totalCents += costCents * qty;
      lines.push({
        lineNum: lineNum++,
        productId: pid,
        sku: p.sku,
        productName: p.product_name,
        qtyOrdered: qty,
        unitCostCents: costCents,
      });
    }

    const settingsRes = await db.query<{ po_approval_threshold_cents: string }>(
      `SELECT po_approval_threshold_cents::text AS po_approval_threshold_cents FROM public.company_settings WHERE org_id = $1 LIMIT 1`,
      [tenant.orgId],
    );
    const thresholdCents = Number(settingsRes.rows[0]?.po_approval_threshold_cents ?? "50000");
    const requiresApproval = totalCents > thresholdCents;
    const status: PurchaseOrderStatus = requiresApproval ? "pending_approval" : "approved";
    const poId = makeId("po");

    await db.query(
      `
      INSERT INTO public.purchase_orders (
        org_id, po_id, supplier_id, status, total_cents, notes, requested_by, approved_by, approved_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `,
      [
        tenant.orgId,
        poId,
        supplier.supplier_id,
        status,
        totalCents,
        input.notes?.trim() ?? "",
        tenant.userId,
        requiresApproval ? null : tenant.userId,
        requiresApproval ? null : new Date().toISOString(),
      ],
    );

    for (const line of lines) {
      await db.query(
        `
        INSERT INTO public.purchase_order_lines (
          org_id, po_id, line_num, product_id, qty_ordered, unit_cost_cents, qty_received
        )
        VALUES ($1, $2, $3, $4, $5, $6, 0)
        `,
        [tenant.orgId, poId, line.lineNum, line.productId, line.qtyOrdered, line.unitCostCents],
      );
    }

    const detail: PurchaseOrderDetail = {
      poId,
      supplierId: supplier.supplier_id,
      supplierName: supplier.supplier_name,
      paymentTerms: supplier.payment_terms,
      leadTimeDays: Number(supplier.lead_time_days),
      status,
      totalUsd: Number((totalCents / 100).toFixed(2)),
      notes: input.notes?.trim() ? wrapUntrustedText("po.notes", input.notes.trim()) : "",
      requestedBy: tenant.userId,
      approvedBy: requiresApproval ? null : tenant.userId,
      workflowInstanceId: null,
      reminderSentAt: null,
      createdAt: new Date().toISOString(),
      approvedAt: requiresApproval ? null : new Date().toISOString(),
      receivedAt: null,
      lines: lines.map((l) => ({
        lineNum: l.lineNum,
        productId: l.productId,
        sku: l.sku,
        productName: l.productName,
        qtyOrdered: l.qtyOrdered,
        unitCostUsd: Number((l.unitCostCents / 100).toFixed(2)),
        lineTotalUsd: Number(((l.unitCostCents * l.qtyOrdered) / 100).toFixed(2)),
        qtyReceived: 0,
      })),
    };

    return {
      ok: true as const,
      requiresApproval,
      thresholdUsd: Number((thresholdCents / 100).toFixed(2)),
      purchaseOrder: detail,
    };
  });
}

async function fetchPurchaseOrderInTx(
  db: SqlExecutor,
  orgId: string,
  poId: string,
): Promise<PurchaseOrderDetail | null> {
  const poRes = await db.query<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    payment_terms: string;
    lead_time_days: number;
    status: PurchaseOrderStatus;
    total_cents: string;
    notes: string;
    requested_by: string;
    approved_by: string | null;
    workflow_instance_id: string | null;
    reminder_sent_at: string | null;
    created_at: string;
    approved_at: string | null;
    received_at: string | null;
  }>(
    `
    SELECT
      po.po_id, po.supplier_id, s.supplier_name, s.payment_terms, s.lead_time_days,
      po.status, po.total_cents::text AS total_cents, po.notes,
      po.requested_by, po.approved_by, po.workflow_instance_id,
      po.reminder_sent_at::text AS reminder_sent_at,
      po.created_at::text AS created_at,
      po.approved_at::text AS approved_at,
      po.received_at::text AS received_at
    FROM public.purchase_orders po
    JOIN public.suppliers s
      ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
    WHERE po.org_id = $1 AND po.po_id = $2
    LIMIT 1
    `,
    [orgId, poId],
  );
  const po = poRes.rows[0];
  if (!po) return null;

  const linesRes = await db.query<{
    line_num: number;
    product_id: string;
    sku: string;
    product_name: string;
    qty_ordered: number;
    unit_cost_cents: string;
    qty_received: number;
  }>(
    `
    SELECT
      pol.line_num, pol.product_id, p.sku, p.product_name,
      pol.qty_ordered, pol.unit_cost_cents::text AS unit_cost_cents, pol.qty_received
    FROM public.purchase_order_lines pol
    JOIN public.products p
      ON p.org_id = pol.org_id AND p.product_id = pol.product_id
    WHERE pol.org_id = $1 AND pol.po_id = $2
    ORDER BY pol.line_num ASC
    `,
    [orgId, poId],
  );

  return {
    poId: po.po_id,
    supplierId: po.supplier_id,
    supplierName: po.supplier_name,
    paymentTerms: po.payment_terms,
    leadTimeDays: Number(po.lead_time_days),
    status: po.status,
    totalUsd: Number((Number(po.total_cents) / 100).toFixed(2)),
    notes: po.notes ? wrapUntrustedText("po.notes", po.notes) : "",
    requestedBy: po.requested_by,
    approvedBy: po.approved_by,
    workflowInstanceId: po.workflow_instance_id,
    reminderSentAt: po.reminder_sent_at,
    createdAt: po.created_at,
    approvedAt: po.approved_at,
    receivedAt: po.received_at,
    lines: linesRes.rows.map((l) => {
      const unitUsd = Number((Number(l.unit_cost_cents) / 100).toFixed(2));
      return {
        lineNum: Number(l.line_num),
        productId: l.product_id,
        sku: l.sku,
        productName: l.product_name,
        qtyOrdered: Number(l.qty_ordered),
        unitCostUsd: unitUsd,
        lineTotalUsd: Number((unitUsd * Number(l.qty_ordered)).toFixed(2)),
        qtyReceived: Number(l.qty_received),
      };
    }),
  };
}

export async function getPurchaseOrder(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  poId: string,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const po = await fetchPurchaseOrderInTx(db, tenant.orgId, poId.trim());
    if (!po) {
      return {
        ok: false as const,
        error: `Purchase order "${poId}" not found in "${tenant.orgName}".`,
      };
    }
    return { ok: true as const, orgId: tenant.orgId, orgName: tenant.orgName, purchaseOrder: po };
  });
}

export async function listPurchaseOrders(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  status?: PurchaseOrderStatus,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const params: unknown[] = [tenant.orgId];
    const filterSql = status ? `AND po.status = $2` : "";
    if (status) params.push(status);

    const res = await db.query<{
      po_id: string;
      supplier_id: string;
      supplier_name: string;
      status: PurchaseOrderStatus;
      total_cents: string;
      workflow_instance_id: string | null;
      reminder_sent_at: string | null;
      created_at: string;
    }>(
      `
      SELECT
        po.po_id, po.supplier_id, s.supplier_name, po.status,
        po.total_cents::text AS total_cents, po.workflow_instance_id,
        po.reminder_sent_at::text AS reminder_sent_at, po.created_at::text AS created_at
      FROM public.purchase_orders po
      JOIN public.suppliers s
        ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.org_id = $1 ${filterSql}
      ORDER BY po.created_at DESC
      LIMIT 30
      `,
      params,
    );

    return {
      orgId: tenant.orgId,
      orgName: tenant.orgName,
      purchaseOrders: res.rows.map((r) => ({
        poId: r.po_id,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        status: r.status,
        totalUsd: Number((Number(r.total_cents) / 100).toFixed(2)),
        workflowInstanceId: r.workflow_instance_id,
        reminderSentAt: r.reminder_sent_at,
        createdAt: r.created_at,
      })),
    };
  });
}

export async function decidePurchaseOrder(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  poId: string,
  decision: "approved" | "rejected" | "cancelled",
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can ${decision.replace("ed", "e")} purchase orders. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  return routeForTenant(routerEnv, tenant, async (db) => {
    await db.query(
      `SELECT po_id FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`,
      [tenant.orgId, poId.trim()],
    );
    const existing = await fetchPurchaseOrderInTx(db, tenant.orgId, poId.trim());
    if (!existing) {
      return { ok: false as const, error: `Purchase order "${poId}" not found in "${tenant.orgName}".` };
    }
    if (existing.status === "received") {
      return { ok: false as const, error: `Purchase order "${poId}" is already received and cannot be changed.` };
    }
    if (decision !== "cancelled" && existing.status !== "pending_approval") {
      return {
        ok: false as const,
        error: `Purchase order "${poId}" has status "${existing.status}" (expected "pending_approval").`,
      };
    }

    await db.query(
      `
      UPDATE public.purchase_orders
      SET status = $3,
          approved_by = $4,
          approved_at = CASE WHEN $3 = 'approved' THEN NOW() ELSE approved_at END
      WHERE org_id = $1 AND po_id = $2
      `,
      [tenant.orgId, existing.poId, decision, tenant.userId],
    );

    const updated = await fetchPurchaseOrderInTx(db, tenant.orgId, existing.poId);
    return { ok: true as const, purchaseOrder: updated! };
  });
}

export async function receivePoDelivery(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  poId: string,
  note?: string,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    await db.query(
      `SELECT po_id FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`,
      [tenant.orgId, poId.trim()],
    );
    const existing = await fetchPurchaseOrderInTx(db, tenant.orgId, poId.trim());
    if (!existing) {
      return { ok: false as const, error: `Purchase order "${poId}" not found in "${tenant.orgName}".` };
    }
    if (existing.status !== "approved") {
      return {
        ok: false as const,
        error: `Purchase order "${poId}" must be "approved" before receiving stock (current status: "${existing.status}").`,
      };
    }

    await db.query(
      `
      UPDATE public.purchase_orders
      SET status = 'received', received_at = NOW()
      WHERE org_id = $1 AND po_id = $2
      `,
      [tenant.orgId, existing.poId],
    );

    await db.query(
      `
      UPDATE public.purchase_order_lines
      SET qty_received = qty_ordered
      WHERE org_id = $1 AND po_id = $2
      `,
      [tenant.orgId, existing.poId],
    );

    for (const line of existing.lines) {
      await db.query(
        `
        INSERT INTO public.stock_movements (
          org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by
        )
        VALUES ($1, $2, $3, 'receipt', $4, 'purchase_order', $5, $6, $7)
        `,
        [
          tenant.orgId,
          makeId("mov"),
          line.productId,
          line.qtyOrdered,
          existing.poId,
          note?.trim() || `Received against ${existing.poId}`,
          tenant.userId,
        ],
      );
    }

    const updated = await fetchPurchaseOrderInTx(db, tenant.orgId, existing.poId);
    return {
      ok: true as const,
      linesReceived: existing.lines.length,
      purchaseOrder: updated!,
    };
  });
}

export async function getInventoryDashboard(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  draftItemCount = 0,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const stockItems = await queryStockItems(db, tenant.orgId, {});
    const lowStockItems = stockItems.filter((item) => item.belowReorder);
    const totalUnitsOnHand = stockItems.reduce((sum, item) => sum + item.onHandQty, 0);
    const totalStockValueUsd = Number(
      stockItems.reduce((sum, item) => sum + item.stockValueUsd, 0).toFixed(2),
    );

    const poRes = await db.query<{
      status: PurchaseOrderStatus;
      cnt: string;
      spend_cents: string;
    }>(
      `
      SELECT status, COUNT(*)::text AS cnt, COALESCE(SUM(total_cents), 0)::text AS spend_cents
      FROM public.purchase_orders
      WHERE org_id = $1
      GROUP BY status
      `,
      [tenant.orgId],
    );

    let pendingApprovalCount = 0;
    let openPoCount = 0;
    let openPoSpendUsd = 0;
    for (const r of poRes.rows) {
      const cnt = Number(r.cnt);
      const usd = Number(r.spend_cents) / 100;
      if (r.status === "pending_approval") {
        pendingApprovalCount += cnt;
        openPoCount += cnt;
        openPoSpendUsd += usd;
      } else if (r.status === "approved") {
        openPoCount += cnt;
        openPoSpendUsd += usd;
      }
    }

    const supRes = await db.query<{
      supplier_id: string;
      supplier_name: string;
      po_count: string;
      total_cents: string;
    }>(
      `
      SELECT
        s.supplier_id,
        s.supplier_name,
        COUNT(po.po_id)::text AS po_count,
        COALESCE(SUM(po.total_cents), 0)::text AS total_cents
      FROM public.suppliers s
      LEFT JOIN public.purchase_orders po
        ON po.org_id = s.org_id AND po.supplier_id = s.supplier_id AND po.status NOT IN ('rejected', 'cancelled')
      WHERE s.org_id = $1
      GROUP BY s.supplier_id, s.supplier_name
      ORDER BY COALESCE(SUM(po.total_cents), 0) DESC, s.supplier_name ASC
      LIMIT 5
      `,
      [tenant.orgId],
    );

    const impRes = await db.query<{
      import_id: string;
      status: string;
      applied_rows: number;
      failed_rows: number;
      created_at: string;
    }>(
      `
      SELECT import_id, status, applied_rows, failed_rows, created_at::text AS created_at
      FROM public.inventory_imports
      WHERE org_id = $1
      ORDER BY created_at DESC
      LIMIT 5
      `,
      [tenant.orgId],
    );

    return {
      orgId: tenant.orgId,
      orgName: tenant.orgName,
      totalSkus: stockItems.length,
      totalUnitsOnHand,
      totalStockValueUsd,
      lowStockCount: lowStockItems.length,
      pendingApprovalCount,
      openPoCount,
      openPoSpendUsd: Number(openPoSpendUsd.toFixed(2)),
      draftItemCount,
      lowStockItems: lowStockItems.slice(0, 8),
      topSuppliers: supRes.rows.map((s) => ({
        supplierId: s.supplier_id,
        supplierName: s.supplier_name,
        poCount: Number(s.po_count),
        totalSpendUsd: Number((Number(s.total_cents) / 100).toFixed(2)),
      })),
      recentImports: impRes.rows.map((imp) => ({
        importId: imp.import_id,
        status: imp.status,
        appliedRows: Number(imp.applied_rows),
        failedRows: Number(imp.failed_rows),
        createdAt: imp.created_at,
      })),
    };
  });
}
