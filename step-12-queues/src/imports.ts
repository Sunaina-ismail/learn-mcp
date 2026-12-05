import * as z from "zod";
import { resolveSharedConnectionString, routeForTenant, type TenantRouterEnv } from "./router";
import { forTenant, type SqlExecutor } from "./db";
import { IsoDateSchema } from "./sales";
import {
  createTenantEnvelope,
  resolveTenantContext,
  type IsolationTier,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_CSV_BYTES = 65_536;
export const MAX_IMPORT_ROWS = 500;
export const MAX_FAILURE_SAMPLES = 25;

export const EXPECTED_CSV_HEADER = [
  "customerId",
  "orderDate",
  "status",
  "productId",
  "quantity",
] as const;

const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);

export function canImportOrders(role: string): boolean {
  return ALLOWED_IMPORT_ROLES.has(role);
}

export const BulkImportOrdersInputSchema = z.object({
  csv: z
    .string()
    .min(1, "CSV payload cannot be empty.")
    .max(
      MAX_CSV_BYTES,
      `CSV payload exceeds ${MAX_CSV_BYTES} byte limit. Split large imports into separate files.`,
    )
    .describe(
      "CSV text with header customerId,orderDate,status,productId,quantity (max 500 rows, max 64 KiB).",
    ),
});

export const GetImportStatusInputSchema = z.object({
  importId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Import ID returned by bulk_import_orders."),
});

export const ImportQueueRowSchema = z.object({
  rowNum: z.number().int().positive(),
  rawLine: z.string(),
});

export const ImportQueueMessageSchema = z.object({
  kind: z.literal("bulk_order_import_batch"),
  envelope: z.object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
  }),
  importId: z.string().min(1).max(80),
  batchIndex: z.number().int().nonnegative(),
  totalBatches: z.number().int().positive(),
  rows: z.array(ImportQueueRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});

export type ImportQueueMessage = z.infer<typeof ImportQueueMessageSchema>;

export interface ParsedCsvRowData {
  customerId: string;
  orderDate: string;
  status: "pending" | "paid";
  productId: string;
  quantity: number;
}

/**
 * Splits a single CSV line handling double-quoted fields and escaped quotes ("").
 */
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
      if (current.length > 0) {
        return null;
      }
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }

  if (inQuotes) {
    return null;
  }

  fields.push(current.trim());
  return fields;
}

export function validateAndExtractCsvRows(csvText: string):
  | { ok: true; rows: Array<{ rowNum: number; rawLine: string }> }
  | { ok: false; error: string } {
  const normalized = csvText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n").filter((line) => line.trim().length > 0);

  if (lines.length < 2) {
    return {
      ok: false,
      error: `CSV must include header "${EXPECTED_CSV_HEADER.join(",")}" and at least 1 data row.`,
    };
  }

  const headerFields = splitCsvLine(lines[0]!);
  if (
    !headerFields ||
    headerFields.length !== EXPECTED_CSV_HEADER.length ||
    EXPECTED_CSV_HEADER.some((col, idx) => headerFields[idx] !== col)
  ) {
    return {
      ok: false,
      error: `Invalid CSV header. Expected exact columns: ${EXPECTED_CSV_HEADER.join(",")}`,
    };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      error: `CSV has ${dataLines.length} data rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import.`,
    };
  }

  return {
    ok: true,
    rows: dataLines.map((rawLine, index) => ({
      rowNum: index + 1,
      rawLine,
    })),
  };
}

export function parseOrderCsvRow(rawLine: string):
  | { ok: true; data: ParsedCsvRowData }
  | { ok: false; error: string } {
  const fields = splitCsvLine(rawLine);
  if (!fields || fields.length !== EXPECTED_CSV_HEADER.length) {
    return {
      ok: false,
      error: `Malformed CSV row: expected ${EXPECTED_CSV_HEADER.length} columns (${EXPECTED_CSV_HEADER.join(",")}).`,
    };
  }

  const [customerId, orderDateRaw, statusRaw, productId, quantityRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (!customerId || customerId.length > 80) {
    return { ok: false, error: "Missing or invalid customerId." };
  }

  const parsedDateFormat = IsoDateSchema.safeParse(orderDateRaw);
  if (!parsedDateFormat.success) {
    return { ok: false, error: `Invalid orderDate "${orderDateRaw}". Use YYYY-MM-DD.` };
  }
  const calendarDate = new Date(`${parsedDateFormat.data}T00:00:00Z`);
  if (
    Number.isNaN(calendarDate.getTime()) ||
    calendarDate.toISOString().slice(0, 10) !== parsedDateFormat.data
  ) {
    return { ok: false, error: `Invalid calendar date "${orderDateRaw}".` };
  }

  if (statusRaw !== "pending" && statusRaw !== "paid") {
    return {
      ok: false,
      error: `Invalid status "${statusRaw}". Import supports "pending" or "paid".`,
    };
  }

  if (!productId || productId.length > 80) {
    return { ok: false, error: "Missing or invalid productId." };
  }

  if (!/^\d+$/.test(quantityRaw)) {
    return { ok: false, error: `Invalid quantity "${quantityRaw}". Must be an integer 1..1000.` };
  }
  const quantity = Number(quantityRaw);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    return { ok: false, error: `Quantity "${quantityRaw}" must be between 1 and 1000.` };
  }

  return {
    ok: true,
    data: {
      customerId,
      orderDate: parsedDateFormat.data,
      status: statusRaw,
      productId,
      quantity,
    },
  };
}

export function chunkImportRows<T>(items: T[], size = IMPORT_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Records a new bulk import job in Neon and pre-seeds pending row trackers so
 * get_import_status can report exact remaining work immediately.
 */
export async function createImportJobRecord(
  db: SqlExecutor,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
  rowNums: number[],
  totalBatches: number,
): Promise<void> {
  await db.query(
    `
    INSERT INTO public.order_imports (
      org_id, import_id, user_id, status, total_rows, total_batches
    )
    VALUES ($1, $2, $3, 'queued', $4, $5)
    `,
    [tenant.orgId, importId, tenant.userId, rowNums.length, totalBatches],
  );

  await db.query(
    `
    INSERT INTO public.order_import_rows (org_id, import_id, row_num, status)
    SELECT $1, $2, row_num, 'pending'
    FROM UNNEST($3::int[]) AS row_num
    ON CONFLICT (org_id, import_id, row_num) DO NOTHING
    `,
    [tenant.orgId, importId, rowNums],
  );
}

/**
 * Looks up a tenant's isolation tier directly from Postgres when a background
 * job needs to update import refusal/DLQ state without an active HTTP token.
 */
async function resolveOrgTierFromDb(
  routerEnv: TenantRouterEnv,
  orgId: string,
): Promise<IsolationTier> {
  const sharedConn = resolveSharedConnectionString(routerEnv);
  if (!sharedConn) {
    return "shared";
  }

  try {
    const tier = await forTenant(sharedConn, orgId, async (db) => {
      const res = await db.query<{ tier: string }>(
        `SELECT tier FROM public.tenants WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      return res.rows[0]?.tier === "enterprise" ? "enterprise" : "shared";
    });
    return tier;
  } catch {
    return "shared";
  }
}

async function markImportRowTerminal(
  db: SqlExecutor,
  params: {
    orgId: string;
    importId: string;
    rowNum: number;
    status: "succeeded" | "failed" | "refused";
    orderId?: string | null;
    errorMessage?: string | null;
  },
): Promise<void> {
  await db.query(
    `
    INSERT INTO public.order_import_rows (
      org_id, import_id, row_num, status, order_id, error_message, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, NOW())
    ON CONFLICT (org_id, import_id, row_num)
    DO UPDATE SET
      status = EXCLUDED.status,
      order_id = EXCLUDED.order_id,
      error_message = EXCLUDED.error_message,
      updated_at = NOW()
    WHERE public.order_import_rows.status = 'pending'
    `,
    [
      params.orgId,
      params.importId,
      params.rowNum,
      params.status,
      params.orderId ?? null,
      params.errorMessage ?? null,
    ],
  );
}

async function syncImportCompletionStatus(
  db: SqlExecutor,
  orgId: string,
  importId: string,
): Promise<void> {
  const countsRes = await db.query<{
    pending_count: number;
    failed_count: number;
    refused_count: number;
  }>(
    `
    SELECT
      COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
      COUNT(*) FILTER (WHERE status IN ('failed', 'refused'))::int AS failed_count,
      COUNT(*) FILTER (WHERE status = 'refused')::int AS refused_count
    FROM public.order_import_rows
    WHERE org_id = $1 AND import_id = $2
    `,
    [orgId, importId],
  );

  const counts = countsRes.rows[0];
  if (!counts) return;

  if (Number(counts.pending_count) === 0) {
    const nextStatus =
      Number(counts.refused_count) > 0
        ? "refused"
        : Number(counts.failed_count) > 0
          ? "completed_with_errors"
          : "completed";

    await db.query(
      `
      UPDATE public.order_imports
      SET
        status = CASE WHEN status = 'refused' THEN 'refused' ELSE $3 END,
        finished_at = COALESCE(finished_at, NOW()),
        updated_at = NOW()
      WHERE org_id = $1 AND import_id = $2
      `,
      [orgId, importId, nextStatus],
    );
  } else {
    await db.query(
      `
      UPDATE public.order_imports
      SET
        status = CASE WHEN status = 'queued' THEN 'processing' ELSE status END,
        updated_at = NOW()
      WHERE org_id = $1 AND import_id = $2
      `,
      [orgId, importId],
    );
  }
}

async function insertImportedOrderIdempotently(
  db: SqlExecutor,
  params: {
    orgId: string;
    importId: string;
    rowNum: number;
    order: ParsedCsvRowData;
  },
): Promise<
  | { ok: true; orderId: string; deduplicated: boolean }
  | { ok: false; error: string }
> {
  const customerRes = await db.query<{ customer_id: string }>(
    `
    SELECT customer_id
    FROM public.customers
    WHERE org_id = $1 AND customer_id = $2
    LIMIT 1
    `,
    [params.orgId, params.order.customerId],
  );
  if (!customerRes.rows[0]) {
    return { ok: false, error: "Customer not found." };
  }

  const productRes = await db.query<{
    product_id: string;
    current_price_cents: number;
  }>(
    `
    SELECT product_id, current_price_cents
    FROM public.products
    WHERE org_id = $1 AND product_id = $2 AND is_active = TRUE
    LIMIT 1
    `,
    [params.orgId, params.order.productId],
  );
  const product = productRes.rows[0];
  if (!product) {
    return { ok: false, error: "Product not found or inactive." };
  }

  const candidateOrderId = `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const insertOrderRes = await db.query<{ order_id: string }>(
    `
    INSERT INTO public.orders (
      org_id, order_id, customer_id, order_date, status, import_id, import_row_num
    )
    VALUES ($1, $2, $3, $4::date, $5, $6, $7)
    ON CONFLICT (org_id, import_id, import_row_num)
    WHERE import_id IS NOT NULL AND import_row_num IS NOT NULL
    DO NOTHING
    RETURNING order_id
    `,
    [
      params.orgId,
      candidateOrderId,
      params.order.customerId,
      params.order.orderDate,
      params.order.status,
      params.importId,
      params.rowNum,
    ],
  );

  const inserted = insertOrderRes.rows[0];
  if (!inserted) {
    const existingOrder = await db.query<{ order_id: string }>(
      `
      SELECT order_id
      FROM public.orders
      WHERE org_id = $1 AND import_id = $2 AND import_row_num = $3
      LIMIT 1
      `,
      [params.orgId, params.importId, params.rowNum],
    );
    return {
      ok: true,
      orderId: existingOrder.rows[0]?.order_id ?? candidateOrderId,
      deduplicated: true,
    };
  }

  await db.query(
    `
    INSERT INTO public.order_items (
      org_id, order_id, line_num, product_id, quantity, unit_price_cents
    )
    VALUES ($1, $2, 1, $3, $4, $5)
    `,
    [
      params.orgId,
      inserted.order_id,
      product.product_id,
      params.order.quantity,
      Number(product.current_price_cents),
    ],
  );

  return { ok: true, orderId: inserted.order_id, deduplicated: false };
}

async function markImportRefusedInDb(
  routerEnv: TenantRouterEnv,
  envelope: TenantEnvelope,
  importId: string,
  reason: string,
): Promise<void> {
  const tier = await resolveOrgTierFromDb(routerEnv, envelope.orgId);
  await routeForTenant(routerEnv, { orgId: envelope.orgId, tier }, async (db) => {
    const importUpdate = await db.query<{ import_id: string }>(
      `
      UPDATE public.order_imports
      SET
        status = 'refused',
        refused_reason = COALESCE(refused_reason, $4),
        finished_at = COALESCE(finished_at, NOW()),
        updated_at = NOW()
      WHERE org_id = $1 AND import_id = $2 AND user_id = $3
      RETURNING import_id
      `,
      [envelope.orgId, importId, envelope.userId, reason],
    );

    if (!importUpdate.rows[0]) {
      return;
    }

    await db.query(
      `
      UPDATE public.order_import_rows
      SET
        status = 'refused',
        error_message = COALESCE(error_message, $3),
        updated_at = NOW()
      WHERE org_id = $1
        AND import_id = $2
        AND status = 'pending'
      `,
      [envelope.orgId, importId, reason],
    );
  });
}

async function processMainImportMessage(
  msg: ImportQueueMessage,
  deps: { db: D1Database; routerEnv: TenantRouterEnv },
): Promise<void> {
  const sharedConn = resolveSharedConnectionString(deps.routerEnv);
  const tenant = await resolveTenantContext({
    d1: deps.db,
    sharedConnectionString: sharedConn,
    userId: msg.envelope.userId,
    tokenOrgId: msg.envelope.orgId,
  });

  if (!tenant || !canImportOrders(tenant.role)) {
    const reason = !tenant
      ? "Authorization revoked: user is no longer a member of this company."
      : `Authorization revoked: role "${tenant.role}" is not permitted to import orders.`;

    await markImportRefusedInDb(
      deps.routerEnv,
      msg.envelope,
      msg.importId,
      reason,
    );
    return;
  }

  await routeForTenant(deps.routerEnv, tenant, async (db) => {
    const headerRes = await db.query<{
      import_id: string;
      status: string;
      refused_reason: string | null;
    }>(
      `
      SELECT import_id, status, refused_reason
      FROM public.order_imports
      WHERE org_id = $1 AND import_id = $2 AND user_id = $3
      LIMIT 1
      `,
      [tenant.orgId, msg.importId, tenant.userId],
    );

    const importRecord = headerRes.rows[0];
    if (!importRecord) {
      // Forged or unknown import envelope: refuse silently without writing any order.
      return;
    }

    if (importRecord.status === "refused") {
      const refusalReason =
        importRecord.refused_reason ?? "Import was previously refused.";
      for (const row of msg.rows) {
        await markImportRowTerminal(db, {
          orgId: tenant.orgId,
          importId: msg.importId,
          rowNum: row.rowNum,
          status: "refused",
          errorMessage: refusalReason,
        });
      }
      return;
    }

    for (const row of msg.rows) {
      const existingRow = await db.query<{ status: string }>(
        `
        SELECT status
        FROM public.order_import_rows
        WHERE org_id = $1 AND import_id = $2 AND row_num = $3
        LIMIT 1
        `,
        [tenant.orgId, msg.importId, row.rowNum],
      );

      if (existingRow.rows[0] && existingRow.rows[0].status !== "pending") {
        continue;
      }

      const parsed = parseOrderCsvRow(row.rawLine);
      if (!parsed.ok) {
        await markImportRowTerminal(db, {
          orgId: tenant.orgId,
          importId: msg.importId,
          rowNum: row.rowNum,
          status: "failed",
          errorMessage: parsed.error,
        });
        continue;
      }

      const inserted = await insertImportedOrderIdempotently(db, {
        orgId: tenant.orgId,
        importId: msg.importId,
        rowNum: row.rowNum,
        order: parsed.data,
      });

      if (!inserted.ok) {
        await markImportRowTerminal(db, {
          orgId: tenant.orgId,
          importId: msg.importId,
          rowNum: row.rowNum,
          status: "failed",
          errorMessage: inserted.error,
        });
        continue;
      }

      await markImportRowTerminal(db, {
        orgId: tenant.orgId,
        importId: msg.importId,
        rowNum: row.rowNum,
        status: "succeeded",
        orderId: inserted.orderId,
      });
    }

    await syncImportCompletionStatus(db, tenant.orgId, msg.importId);
  });
}

async function processDeadLetterImportMessage(
  msg: ImportQueueMessage,
  deps: { routerEnv: TenantRouterEnv },
): Promise<void> {
  const tier = await resolveOrgTierFromDb(deps.routerEnv, msg.envelope.orgId);
  const dlqReason =
    "Queue batch moved to dead-letter queue after exhausting delivery retries.";

  await routeForTenant(deps.routerEnv, { orgId: msg.envelope.orgId, tier }, async (db) => {
    const importExists = await db.query<{ import_id: string }>(
      `
      SELECT import_id
      FROM public.order_imports
      WHERE org_id = $1 AND import_id = $2 AND user_id = $3
      LIMIT 1
      `,
      [msg.envelope.orgId, msg.importId, msg.envelope.userId],
    );
    if (!importExists.rows[0]) {
      return;
    }

    await db.query(
      `
      UPDATE public.order_import_rows
      SET
        status = 'failed',
        error_message = COALESCE(error_message, $4),
        updated_at = NOW()
      WHERE org_id = $1
        AND import_id = $2
        AND row_num = ANY($3::int[])
        AND status = 'pending'
      `,
      [
        msg.envelope.orgId,
        msg.importId,
        msg.rows.map((r) => r.rowNum),
        dlqReason,
      ],
    );

    await syncImportCompletionStatus(db, msg.envelope.orgId, msg.importId);
  });
}

/**
 * Handles Cloudflare Queue batches for both `learn-mcp-step-12-order-imports`
 * and `learn-mcp-step-12-order-imports-dlq`.
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<unknown>,
  deps: { db: D1Database; routerEnv: TenantRouterEnv },
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");

  for (const message of batch.messages) {
    const parsed = ImportQueueMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      message.ack();
      continue;
    }

    try {
      if (isDlq) {
        await processDeadLetterImportMessage(parsed.data, {
          routerEnv: deps.routerEnv,
        });
      } else {
        await processMainImportMessage(parsed.data, deps);
      }
      message.ack();
    } catch (error) {
      if (isDlq) {
        // Avoid infinite DLQ loops while still surfacing details via console error.
        console.error(
          `[import-dlq] Failed finalizing DLQ batch for import ${parsed.data.importId}:`,
          error instanceof Error ? error.message : String(error),
        );
        message.ack();
      } else {
        // Transient error (e.g., Postgres/Hyperdrive unavailable): trigger queue retry.
        message.retry();
      }
    }
  }
}

export interface ImportStatusResult {
  importId: string;
  orgId: string;
  status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
  finished: boolean;
  refusedReason: string | null;
  totalRows: number;
  doneRows: number;
  failedRows: number;
  refusedRows: number;
  pendingRows: number;
  totalBatches: number;
  failuresTruncated: boolean;
  failures: Array<{
    rowNum: number;
    status: "failed" | "refused";
    reason: string;
  }>;
  createdAt: string;
  finishedAt: string | null;
}

export async function getImportStatusForUser(
  db: SqlExecutor,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
): Promise<ImportStatusResult | null> {
  const headerRes = await db.query<{
    import_id: string;
    org_id: string;
    status: ImportStatusResult["status"];
    refused_reason: string | null;
    total_rows: number;
    total_batches: number;
    created_at: string;
    finished_at: string | null;
  }>(
    `
    SELECT
      import_id,
      org_id,
      status,
      refused_reason,
      total_rows,
      total_batches,
      created_at::text AS created_at,
      finished_at::text AS finished_at
    FROM public.order_imports
    WHERE org_id = $1 AND import_id = $2 AND user_id = $3
    LIMIT 1
    `,
    [tenant.orgId, importId, tenant.userId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    return null;
  }

  const countsRes = await db.query<{
    done_rows: number;
    failed_rows: number;
    refused_rows: number;
    pending_rows: number;
  }>(
    `
    SELECT
      COUNT(*) FILTER (WHERE status = 'succeeded')::int AS done_rows,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_rows,
      COUNT(*) FILTER (WHERE status = 'refused')::int AS refused_rows,
      COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_rows
    FROM public.order_import_rows
    WHERE org_id = $1 AND import_id = $2
    `,
    [tenant.orgId, importId],
  );
  const counts = countsRes.rows[0] ?? {
    done_rows: 0,
    failed_rows: 0,
    refused_rows: 0,
    pending_rows: header.total_rows,
  };

  const failuresRes = await db.query<{
    row_num: number;
    status: "failed" | "refused";
    error_message: string | null;
  }>(
    `
    SELECT row_num, status, error_message
    FROM public.order_import_rows
    WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
    ORDER BY row_num ASC
    LIMIT $3
    `,
    [tenant.orgId, importId, MAX_FAILURE_SAMPLES + 1],
  );

  const failuresTruncated = failuresRes.rows.length > MAX_FAILURE_SAMPLES;
  const failures = failuresRes.rows.slice(0, MAX_FAILURE_SAMPLES).map((row) => ({
    rowNum: Number(row.row_num),
    status: row.status,
    reason: row.error_message ?? "Row failed without detailed message.",
  }));

  const finished =
    header.status === "completed" ||
    header.status === "completed_with_errors" ||
    header.status === "refused";

  return {
    importId: header.import_id,
    orgId: header.org_id,
    status: header.status,
    finished,
    refusedReason: header.refused_reason,
    totalRows: Number(header.total_rows),
    doneRows: Number(counts.done_rows),
    failedRows: Number(counts.failed_rows),
    refusedRows: Number(counts.refused_rows),
    pendingRows: Number(counts.pending_rows),
    totalBatches: Number(header.total_batches),
    failuresTruncated,
    failures,
    createdAt: header.created_at,
    finishedAt: header.finished_at,
  };
}

export async function enqueueOrderImport(params: {
  queue: Queue;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  rows: Array<{ rowNum: number; rawLine: string }>;
}): Promise<{
  importId: string;
  orgId: string;
  orgName: string;
  status: "queued";
  totalRows: number;
  totalBatches: number;
  batchSize: number;
}> {
  const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const batches = chunkImportRows(params.rows, IMPORT_BATCH_SIZE);
  const envelope = createTenantEnvelope(params.tenant);

  await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    await createImportJobRecord(
      db,
      params.tenant,
      importId,
      params.rows.map((r) => r.rowNum),
      batches.length,
    );
  });

  const queueMessages: MessageSendRequest<ImportQueueMessage>[] = batches.map(
    (batchRows, batchIndex) => ({
      body: {
        kind: "bulk_order_import_batch",
        envelope,
        importId,
        batchIndex,
        totalBatches: batches.length,
        rows: batchRows,
      },
    }),
  );

  await params.queue.sendBatch(queueMessages);

  return {
    importId,
    orgId: params.tenant.orgId,
    orgName: params.tenant.orgName,
    status: "queued",
    totalRows: params.rows.length,
    totalBatches: batches.length,
    batchSize: IMPORT_BATCH_SIZE,
  };
}
