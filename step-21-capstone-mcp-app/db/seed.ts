import path from "node:path";
import { Pool } from "@neondatabase/serverless";
import { forTenant } from "../src/db.ts";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with env vars supplied directly.
  }
}

export interface SeedCompanyInput {
  orgId: string;
  companyName: string;
  currency: "USD" | "PKR";
  thresholdCents: number;
  variant: "alnoor" | "crescent";
}

export async function seedCompanyInventory(
  connectionString: string,
  company: SeedCompanyInput,
): Promise<void> {
  const isAlnoor = company.variant === "alnoor";
  const prefix = isAlnoor ? "an" : "cr";

  await forTenant(connectionString, company.orgId, async (db) => {
    await db.query(
      `INSERT INTO public.tenants (org_id, company_name, tier)
       VALUES ($1, $2, 'shared')
       ON CONFLICT (org_id) DO UPDATE SET company_name = EXCLUDED.company_name`,
      [company.orgId, company.companyName],
    );

    await db.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, po_approval_threshold_cents)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (org_id) DO NOTHING`,
      [company.orgId, company.currency, company.thresholdCents],
    );

    const existing = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.products WHERE org_id = $1`,
      [company.orgId],
    );
    if (Number(existing.rows[0]?.cnt ?? "0") > 0) {
      return;
    }

    const suppliers = isAlnoor
      ? [
          [`sup_${prefix}_indus`, "Indus Agro Distributors", "Tariq Mahmood", "orders@indusagro.pk", "+92-300-555101", 3, "Net-15"],
          [`sup_${prefix}_mezan`, "Mezan Foods & Oils", "Sadia Kamran", "supply@mezanfoods.pk", "+92-321-555202", 2, "Net-15"],
          [`sup_${prefix}_highland`, "Highland Tea & Roasters", "Bilal Qureshi", "trade@highlandtea.pk", "+92-333-555303", 5, "Net-30"],
        ]
      : [
          [`sup_${prefix}_chenab`, "Chenab Grain Mills", "Usman Raza", "dispatch@chenabmills.pk", "+92-300-777101", 1, "COD"],
          [`sup_${prefix}_ravi`, "Ravi Beverage Depot", "Hina Farooq", "orders@ravidepot.pk", "+92-322-777202", 2, "Net-30"],
        ];

    for (const [id, name, contact, email, phone, leadDays, terms] of suppliers) {
      await db.query(
        `INSERT INTO public.suppliers (org_id, supplier_id, supplier_name, contact_name, email, phone, lead_time_days, payment_terms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (org_id, supplier_id) DO NOTHING`,
        [company.orgId, id, name, contact, email, phone, leadDays, terms],
      );
    }

    const products = isAlnoor
      ? [
          // [id, sku, name, category, unit, supplierId, unitCostCents, reorderPoint, reorderQty, openingQty, soldQty]
          [`prod_${prefix}_oil`, "SKU-OIL-1L", "Sunflower Cooking Oil 1L", "Oils", "bottle", `sup_${prefix}_mezan`, 280, 30, 60, 42, 24], // onHand = 18 (LOW!)
          [`prod_${prefix}_rice`, "SKU-RICE-5KG", "Super Basmati Rice 5kg", "Grains", "bag", `sup_${prefix}_indus`, 950, 20, 40, 35, 22], // onHand = 13 (LOW!)
          [`prod_${prefix}_ghee`, "SKU-GHEE-2KG", "Pure Desi Ghee 2kg", "Dairy", "tin", `sup_${prefix}_mezan`, 1850, 12, 24, 28, 10], // onHand = 18 (OK)
          [`prod_${prefix}_tea`, "SKU-TEA-1KG", "Assam Black Tea 1kg", "Beverages", "pack", `sup_${prefix}_highland`, 820, 18, 36, 20, 9], // onHand = 11 (LOW!)
          [`prod_${prefix}_atta`, "SKU-ATTA-10KG", "Chakki Whole Wheat 10kg", "Grains", "sack", `sup_${prefix}_indus`, 640, 25, 50, 70, 25], // onHand = 45 (OK)
          [`prod_${prefix}_sugar`, "SKU-SUGAR-5KG", "Refined Cane Sugar 5kg", "Staples", "bag", `sup_${prefix}_indus`, 520, 15, 30, 40, 12], // onHand = 28 (OK)
        ]
      : [
          [`prod_${prefix}_masoor`, "SKU-MASOOR-2KG", "Red Lentils Masoor 2kg", "Pulses", "bag", `sup_${prefix}_chenab`, 410, 20, 40, 32, 18], // onHand = 14 (LOW!)
          [`prod_${prefix}_soda`, "SKU-COLA-24PK", "Sparkling Citrus Crate 24pk", "Beverages", "crate", `sup_${prefix}_ravi`, 1100, 10, 20, 34, 8], // onHand = 26 (OK)
          [`prod_${prefix}_spices`, "SKU-TURM-500G", "Organic Turmeric 500g", "Spices", "jar", `sup_${prefix}_chenab`, 340, 15, 30, 19, 10], // onHand = 9 (LOW!)
        ];

    for (const [id, sku, name, cat, unit, supId, cost, rpt, rqty, openQty, soldQty] of products) {
      await db.query(
        `INSERT INTO public.products (org_id, product_id, sku, product_name, category_name, unit_label, supplier_id, unit_cost_cents, reorder_point, reorder_qty)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [company.orgId, id, sku, name, cat, unit, supId, cost, rpt, rqty],
      );

      await db.query(
        `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by)
         VALUES ($1, $2, $3, 'opening', $4, 'seed', 'seed_init', 'Initial opening stock count', 'system_seed')
         ON CONFLICT (org_id, movement_id) DO NOTHING`,
        [company.orgId, `mov_${id}_open`, id, openQty],
      );

      await db.query(
        `INSERT INTO public.stock_movements (org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by)
         VALUES ($1, $2, $3, 'sale', $4, 'seed', 'seed_sales', 'Recorded store dispatches', 'system_seed')
         ON CONFLICT (org_id, movement_id) DO NOTHING`,
        [company.orgId, `mov_${id}_sale`, id, -Number(soldQty)],
      );
    }

    // Seed sample Purchase Orders (1 pending_approval above threshold, 1 received)
    if (isAlnoor) {
      await db.query(
        `INSERT INTO public.purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, requested_by)
         VALUES
           ($1, 'po_an_1001', 'sup_an_indus', 'pending_approval', 57000, 'Urgent basmati & chakki replenishment before weekend', 'seed_staff'),
           ($1, 'po_an_1000', 'sup_an_mezan', 'received', 27800, 'Delivered intact at Bay A', 'seed_staff')
         ON CONFLICT (org_id, po_id) DO NOTHING`,
        [company.orgId],
      );
      await db.query(
        `INSERT INTO public.purchase_order_lines (org_id, po_id, line_num, product_id, qty_ordered, unit_cost_cents, qty_received)
         VALUES
           ($1, 'po_an_1001', 1, 'prod_an_rice', 40, 950, 0),
           ($1, 'po_an_1001', 2, 'prod_an_atta', 30, 640, 0),
           ($1, 'po_an_1000', 1, 'prod_an_oil', 40, 280, 40),
           ($1, 'po_an_1000', 2, 'prod_an_ghee', 9, 1850, 9)
         ON CONFLICT (org_id, po_id, line_num) DO NOTHING`,
        [company.orgId],
      );
    } else {
      await db.query(
        `INSERT INTO public.purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, requested_by)
         VALUES ($1, 'po_cr_2001', 'sup_cr_chenab', 'approved', 26600, 'Metro morning restock approved', 'seed_staff')
         ON CONFLICT (org_id, po_id) DO NOTHING`,
        [company.orgId],
      );
      await db.query(
        `INSERT INTO public.purchase_order_lines (org_id, po_id, line_num, product_id, qty_ordered, unit_cost_cents, qty_received)
         VALUES ($1, 'po_cr_2001', 1, 'prod_cr_masoor', 40, 410, 0),
                ($1, 'po_cr_2001', 2, 'prod_cr_spices', 30, 340, 0)
         ON CONFLICT (org_id, po_id, line_num) DO NOTHING`,
        [company.orgId],
      );
    }
  });
}

async function seedAll(): Promise<void> {
  loadLocalEnv();
  const connectionString = process.env.APP_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("APP_DATABASE_URL or DATABASE_URL is missing in .dev.vars or environment.");
  }

  const samples: SeedCompanyInput[] = [
    {
      orgId: "org_alnoor_demo",
      companyName: "Al-Noor Kiryana & Wholesale",
      currency: "USD",
      thresholdCents: 50000,
      variant: "alnoor",
    },
    {
      orgId: "org_crescent_demo",
      companyName: "Crescent Mart Supplies",
      currency: "USD",
      thresholdCents: 100000,
      variant: "crescent",
    },
  ];

  const extraOrgId = process.argv[2]?.trim();
  if (extraOrgId) {
    samples.push({
      orgId: extraOrgId,
      companyName: process.argv[3]?.trim() || "Sunaina Stockroom Demo",
      currency: "USD",
      thresholdCents: 50000,
      variant: "alnoor",
    });
  }

  for (const company of samples) {
    await seedCompanyInventory(connectionString, company);
    console.log(`Seeded inventory data for ${company.orgId} (${company.companyName}).`);
  }
}

if (import.meta.main) {
  seedAll().catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  });
}
