import * as z from "zod";
import { resolveWorkerConnectionString, routeForTenant, type TenantRouterEnv } from "./router";
import { forTenant } from "./db";
import {
  createTenantEnvelope,
  resolveTenantContext,
  type TenantContext,
} from "./tenant";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_CSV_BYTES = 65_536;
export const MAX_IMPORT_ROWS = 500;
export const MAX_FAILURE_SAMPLES = 25;

export const EXPECTED_CSV_HEADER = [
  "sku",
  "productName",
  "supplierId",
  "unitCostUsd",
  "reorderPoint",
  "reorderQty",
  "openingQty",
] as const;

const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "manager", "member", "staff"]);

export function canImportInventory(role: string): boolean {
  return ALLOWED_IMPORT_ROLES.has(role.trim().toLowerCase());
}

export const BulkImportInventoryInputSchema = z.object({
  csv: z
    .string()
    .min(1, "CSV payload cannot be empty.")
    .max(MAX_CSV_BYTES, `CSV payload exceeds ${MAX_CSV_BYTES} byte limit.`)
    .describe(
      "CSV text with header: sku,productName,supplierId,unitCostUsd,reorderPoint,reorderQty,openingQty (max 500 rows, max 64 KiB).",
    ),
});

export const GetImportStatusInputSchema = z.object({
  importId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Import ID returned by bulk_import_inventory."),
});

export const ImportQueueMessageSchema = z.object({
  kind: z.literal("bulk_inventory_import_batch"),
  envelope: z.object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
  }),
  importId: z.string().min(1).max(80),
  batchIndex: z.number().int().nonnegative(),
  totalBatches: z.number().int().positive(),
  rows: z.array(
    z.object({
      rowNum: z.number().int().positive(),
      rawLine: z.string(),
    }),
  ).min(1).max(IMPORT_BATCH_SIZE),
});

export type ImportQueueMessage = z.infer<typeof ImportQueueMessageSchema>;

export function splitCsvLine(line: string): string[] | null {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (current.length > 0) return null;
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (inQuotes) return null;
  fields.push(current.trim());
  return fields;
}

export function validateInventoryCsvHeader(headerLine: string): boolean {
  const cols = splitCsvLine(headerLine);
  if (!cols || cols.length !== EXPECTED_CSV_HEADER.length) return false;
  return EXPECTED_CSV_HEADER.every((expected, idx) => cols[idx] === expected);
}

export interface ParsedInventoryRow {
  sku: string;
  productName: string;
  supplierId: string;
  unitCostCents: number;
  reorderPoint: number;
  reorderQty: number;
  openingQty: number;
}

export function parseInventoryCsvRow(
  rawLine: string,
): { ok: true; data: ParsedInventoryRow } | { ok: false; error: string } {
  const fields = splitCsvLine(rawLine);
  if (!fields || fields.length !== EXPECTED_CSV_HEADER.length) {
    return { ok: false, error: "Expected 7 columns: sku,productName,supplierId,unitCostUsd,reorderPoint,reorderQty,openingQty." };
  }

  const [skuRaw, nameRaw, supRaw, costRaw, rptRaw, rqtyRaw, openRaw] = fields;
  const sku = (skuRaw ?? "").trim().toUpperCase();
  const productName = (nameRaw ?? "").trim();
  const supplierId = (supRaw ?? "").trim();

  if (!sku || !/^[A-Z0-9._-]{2,40}$/.test(sku)) {
    return { ok: false, error: `Invalid SKU "${skuRaw}".` };
  }
  if (!productName) {
    return { ok: false, error: "productName cannot be empty." };
  }
  if (!supplierId) {
    return { ok: false, error: "supplierId cannot be empty." };
  }

  const unitCostUsd = Number(costRaw);
  if (!Number.isFinite(unitCostUsd) || unitCostUsd < 0) {
    return { ok: false, error: `Invalid unitCostUsd "${costRaw}".` };
  }

  const reorderPoint = Number(rptRaw);
  const reorderQty = Number(rqtyRaw);
  const openingQty = Number(openRaw);
  if (!Number.isInteger(reorderPoint) || reorderPoint < 0) {
    return { ok: false, error: `reorderPoint must be a non-negative integer ("${rptRaw}").` };
  }
  if (!Number.isInteger(reorderQty) || reorderQty <= 0) {
    return { ok: false, error: `reorderQty must be a positive integer ("${rqtyRaw}").` };
  }
  if (!Number.isInteger(openingQty) || openingQty < 0) {
    return { ok: false, error: `openingQty must be a non-negative integer ("${openRaw}").` };
  }

  return {
    ok: true,
    data: {
      sku,
      productName,
      supplierId,
      unitCostCents: Math.round(unitCostUsd * 100),
      reorderPoint,
      reorderQty,
      openingQty,
    },
  };
}

export async function enqueueBulkInventoryImport(params: {
  queue: Queue;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  csv: string;
}) {
  if (!canImportInventory(params.tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Role "${params.tenant.role}" cannot import inventory.`,
    };
  }

  const byteLen = new TextEncoder().encode(params.csv).byteLength;
  if (byteLen > MAX_CSV_BYTES) {
    return {
      ok: false as const,
      error: `CSV size (${byteLen} bytes) exceeds ${MAX_CSV_BYTES} byte limit.`,
    };
  }

  const rawLines = params.csv
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length < 2) {
    return {
      ok: false as const,
      error: `CSV must include header (${EXPECTED_CSV_HEADER.join(",")}) and at least 1 data row.`,
    };
  }

  if (!validateInventoryCsvHeader(rawLines[0]!)) {
    return {
      ok: false as const,
      error: `Invalid CSV header. Expected: ${EXPECTED_CSV_HEADER.join(",")}`,
    };
  }

  const dataRows = rawLines.slice(1).map((rawLine, idx) => ({
    rowNum: idx + 2,
    rawLine,
  }));

  if (dataRows.length > MAX_IMPORT_ROWS) {
    return {
      ok: false as const,
      error: `CSV has ${dataRows.length} rows, exceeding max ${MAX_IMPORT_ROWS} rows per import.`,
    };
  }

  const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const envelope = createTenantEnvelope(params.tenant);

  await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    await db.query(
      `
      INSERT INTO public.inventory_imports (
        org_id, import_id, status, total_rows, applied_rows, failed_rows, requested_by
      )
      VALUES ($1, $2, 'queued', $3, 0, 0, $4)
      `,
      [params.tenant.orgId, importId, dataRows.length, params.tenant.userId],
    );
  });

  const totalBatches = Math.ceil(dataRows.length / IMPORT_BATCH_SIZE);
  const messages: Array<{ body: ImportQueueMessage }> = [];
  for (let b = 0; b < totalBatches; b++) {
    messages.push({
      body: {
        kind: "bulk_inventory_import_batch",
        envelope,
        importId,
        batchIndex: b,
        totalBatches,
        rows: dataRows.slice(b * IMPORT_BATCH_SIZE, (b + 1) * IMPORT_BATCH_SIZE),
      },
    });
  }

  await params.queue.sendBatch(messages);

  return {
    ok: true as const,
    importId,
    status: "queued" as const,
    totalRows: dataRows.length,
    totalBatches,
  };
}

export async function processInventoryImportBatchMessage(params: {
  d1: D1Database;
  routerEnv: TenantRouterEnv;
  message: ImportQueueMessage;
}): Promise<{ applied: number; failed: number; skippedCancelled: boolean }> {
  const { envelope, importId, rows } = params.message;
  const connStr = resolveWorkerConnectionString(params.routerEnv);
  if (!connStr) {
    throw new Error("Missing database connection string for import queue consumer.");
  }

  // Re-verify caller's live D1 membership & role before mutating inventory.
  const liveTenant = await resolveTenantContext({
    d1: params.d1,
    userId: envelope.userId,
    tokenOrgId: envelope.orgId,
  });

  if (!liveTenant || !canImportInventory(liveTenant.role)) {
    await forTenant(connStr, envelope.orgId, async (db) => {
      await db.query(
        `
        UPDATE public.inventory_imports
        SET status = 'cancelled',
            error_summary = 'Cancelled: requester membership or role was revoked before processing.',
            completed_at = NOW()
        WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'processing')
        `,
        [envelope.orgId, importId],
      );
    });
    return { applied: 0, failed: 0, skippedCancelled: true };
  }

  return forTenant(connStr, envelope.orgId, async (db) => {
    const statusCheck = await db.query<{ status: string }>(
      `SELECT status FROM public.inventory_imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [envelope.orgId, importId],
    );
    const curStatus = statusCheck.rows[0]?.status;
    if (!curStatus || curStatus === "cancelled" || curStatus === "failed") {
      return { applied: 0, failed: 0, skippedCancelled: true };
    }

    await db.query(
      `UPDATE public.inventory_imports SET status = 'processing' WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
      [envelope.orgId, importId],
    );

    let applied = 0;
    let failed = 0;

    for (const row of rows) {
      const parsed = parseInventoryCsvRow(row.rawLine);
      if (!parsed.ok) {
        failed += 1;
        await db.query(
          `
          INSERT INTO public.inventory_import_errors (org_id, import_id, row_num, sku, error_message)
          VALUES ($1, $2, $3, '', $4)
          ON CONFLICT (org_id, import_id, row_num) DO UPDATE SET error_message = EXCLUDED.error_message
          `,
          [envelope.orgId, importId, row.rowNum, parsed.error],
        );
        continue;
      }

      const d = parsed.data;
      try {
        const supCheck = await db.query<{ supplier_id: string }>(
          `SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
          [envelope.orgId, d.supplierId],
        );
        if (!supCheck.rows[0]) {
          failed += 1;
          await db.query(
            `
            INSERT INTO public.inventory_import_errors (org_id, import_id, row_num, sku, error_message)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (org_id, import_id, row_num) DO UPDATE SET error_message = EXCLUDED.error_message
            `,
            [envelope.orgId, importId, row.rowNum, d.sku, `Supplier "${d.supplierId}" not found in company.`],
          );
          continue;
        }

        const existingProd = await db.query<{ product_id: string }>(
          `SELECT product_id FROM public.products WHERE org_id = $1 AND sku = $2 LIMIT 1`,
          [envelope.orgId, d.sku],
        );
        const productId = existingProd.rows[0]?.product_id ?? `prod_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        await db.query(
          `
          INSERT INTO public.products (
            org_id, product_id, sku, product_name, supplier_id, unit_cost_cents, reorder_point, reorder_qty
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (org_id, sku) DO UPDATE SET
            product_name = EXCLUDED.product_name,
            supplier_id = EXCLUDED.supplier_id,
            unit_cost_cents = EXCLUDED.unit_cost_cents,
            reorder_point = EXCLUDED.reorder_point,
            reorder_qty = EXCLUDED.reorder_qty
          `,
          [envelope.orgId, productId, d.sku, d.productName, d.supplierId, d.unitCostCents, d.reorderPoint, d.reorderQty],
        );

        if (d.openingQty > 0) {
          await db.query(
            `
            INSERT INTO public.stock_movements (
              org_id, movement_id, product_id, movement_type, delta_qty, reference_type, reference_id, note, created_by
            )
            VALUES ($1, $2, $3, 'opening', $4, 'csv_import', $5, $6, $7)
            ON CONFLICT (org_id, movement_id) DO NOTHING
            `,
            [
              envelope.orgId,
              `mov_${importId}_${row.rowNum}`,
              productId,
              d.openingQty,
              importId,
              `CSV bulk import row ${row.rowNum}`,
              envelope.userId,
            ],
          );
        }

        applied += 1;
      } catch (err) {
        failed += 1;
        await db.query(
          `
          INSERT INTO public.inventory_import_errors (org_id, import_id, row_num, sku, error_message)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (org_id, import_id, row_num) DO UPDATE SET error_message = EXCLUDED.error_message
          `,
          [
            envelope.orgId,
            importId,
            row.rowNum,
            d.sku,
            err instanceof Error ? err.message.slice(0, 200) : "Row insert error",
          ],
        );
      }
    }

    const updatedRes = await db.query<{
      total_rows: number;
      applied_rows: number;
      failed_rows: number;
    }>(
      `
      UPDATE public.inventory_imports
      SET applied_rows = applied_rows + $3,
          failed_rows = failed_rows + $4,
          status = CASE
            WHEN (applied_rows + $3 + failed_rows + $4) >= total_rows THEN 'completed'
            ELSE 'processing'
          END,
          completed_at = CASE
            WHEN (applied_rows + $3 + failed_rows + $4) >= total_rows THEN NOW()
            ELSE completed_at
          END
      WHERE org_id = $1 AND import_id = $2
      RETURNING total_rows, applied_rows, failed_rows
      `,
      [envelope.orgId, importId, applied, failed],
    );

    const summary = updatedRes.rows[0];
    if (summary && summary.applied_rows + summary.failed_rows >= summary.total_rows && summary.failed_rows > 0) {
      await db.query(
        `UPDATE public.inventory_imports SET error_summary = $3 WHERE org_id = $1 AND import_id = $2`,
        [envelope.orgId, importId, `${summary.failed_rows} row(s) failed validation or supplier lookup.`],
      );
    }

    return { applied, failed, skippedCancelled: false };
  });
}

export async function getInventoryImportStatus(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  importId: string,
) {
  return routeForTenant(routerEnv, tenant, async (db) => {
    const impRes = await db.query<{
      import_id: string;
      status: string;
      total_rows: number;
      applied_rows: number;
      failed_rows: number;
      error_summary: string;
      created_at: string;
      completed_at: string | null;
    }>(
      `
      SELECT import_id, status, total_rows, applied_rows, failed_rows, error_summary,
             created_at::text AS created_at, completed_at::text AS completed_at
      FROM public.inventory_imports
      WHERE org_id = $1 AND import_id = $2
      LIMIT 1
      `,
      [tenant.orgId, importId.trim()],
    );
    const imp = impRes.rows[0];
    if (!imp) {
      return { ok: false as const, error: `Import "${importId}" not found in "${tenant.orgName}".` };
    }

    const errRes = await db.query<{ row_num: number; sku: string; error_message: string }>(
      `
      SELECT row_num, sku, error_message
      FROM public.inventory_import_errors
      WHERE org_id = $1 AND import_id = $2
      ORDER BY row_num ASC
      LIMIT $3
      `,
      [tenant.orgId, imp.import_id, MAX_FAILURE_SAMPLES],
    );

    return {
      ok: true as const,
      importJob: {
        importId: imp.import_id,
        status: imp.status,
        totalRows: Number(imp.total_rows),
        appliedRows: Number(imp.applied_rows),
        failedRows: Number(imp.failed_rows),
        errorSummary: imp.error_summary,
        createdAt: imp.created_at,
        completedAt: imp.completed_at,
        failedSamples: errRes.rows,
      },
    };
  });
}
