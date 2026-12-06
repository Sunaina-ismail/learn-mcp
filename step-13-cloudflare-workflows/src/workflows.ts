import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import * as z from "zod";
import { isAdminOrOwner } from "./company";
import type { SqlExecutor } from "./db";
import {
  resolveOrgTierFromDb,
  resolveSharedConnectionString,
  routeForTenant,
  type TenantRouterEnv,
} from "./router";
import {
  createTenantEnvelope,
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const SALES_REPORT_PAGE_SIZE = 50;
export const MAX_REPORT_PAGES = 100;
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";

export const StartSalesReportInputSchema = z.object({
  fiscalYear: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Calendar/fiscal year to aggregate (defaults to current UTC year)."),
});

export const GetReportStatusInputSchema = z.object({
  reportId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Report ID (Workflow instance ID) returned by start_sales_report."),
});

export const ApproveReportInputSchema = z.object({
  reportId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Report ID (Workflow instance ID) waiting for approval."),
  approved: z
    .boolean()
    .default(true)
    .describe("Set true to approve & publish the report, or false to reject it."),
  reason: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe("Optional short approval or rejection note."),
});

export interface SalesReportWorkflowParams {
  readonly envelope: TenantEnvelope;
  readonly reportId: string;
  readonly fiscalYear: number;
}

export interface ReportApprovalEventPayload {
  readonly approved: boolean;
  readonly approverUserId: string;
  readonly approverEmail: string;
  readonly reason?: string;
}

interface ReportLineRow {
  orderId: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPriceCents: number;
}

interface ReportPageCursor {
  orderDate: string;
  orderId: string;
  lineNum: number;
}

export interface AggregatedSalesReport {
  fiscalYear: number;
  totals: {
    orderCount: number;
    lineItemCount: number;
    totalUnits: number;
    totalRevenueUsd: number;
  };
  byMonth: Array<{ month: string; orderCount: number; units: number; revenueUsd: number }>;
  topProducts: Array<{
    productId: string;
    productName: string;
    units: number;
    revenueUsd: number;
  }>;
  topCustomers: Array<{
    customerId: string;
    customerName: string;
    orderCount: number;
    revenueUsd: number;
  }>;
}

interface WorkflowEnv extends TenantRouterEnv {
  DB: D1Database;
}

/**
 * Pure deterministic aggregation used by the Workflow compute step so retries
 * never drift or double-count across pages.
 */
export function aggregateSalesReportLines(
  fiscalYear: number,
  lines: ReportLineRow[],
): { report: AggregatedSalesReport; summaryText: string } {
  const distinctOrders = new Set<string>();
  let totalUnits = 0;
  let totalRevenueCents = 0;

  const monthMap = new Map<
    string,
    { orders: Set<string>; units: number; revenueCents: number }
  >();
  const productMap = new Map<
    string,
    { productId: string; productName: string; units: number; revenueCents: number }
  >();
  const customerMap = new Map<
    string,
    { customerId: string; customerName: string; orders: Set<string>; revenueCents: number }
  >();

  for (const row of lines) {
    distinctOrders.add(row.orderId);
    totalUnits += row.quantity;
    const lineCents = row.quantity * row.unitPriceCents;
    totalRevenueCents += lineCents;

    const month = row.orderDate.slice(0, 7);
    const mEntry = monthMap.get(month) ?? {
      orders: new Set<string>(),
      units: 0,
      revenueCents: 0,
    };
    mEntry.orders.add(row.orderId);
    mEntry.units += row.quantity;
    mEntry.revenueCents += lineCents;
    monthMap.set(month, mEntry);

    const pEntry = productMap.get(row.productId) ?? {
      productId: row.productId,
      productName: row.productName,
      units: 0,
      revenueCents: 0,
    };
    pEntry.units += row.quantity;
    pEntry.revenueCents += lineCents;
    productMap.set(row.productId, pEntry);

    const cEntry = customerMap.get(row.customerId) ?? {
      customerId: row.customerId,
      customerName: row.customerName,
      orders: new Set<string>(),
      revenueCents: 0,
    };
    cEntry.orders.add(row.orderId);
    cEntry.revenueCents += lineCents;
    customerMap.set(row.customerId, cEntry);
  }

  const byMonth = [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, m]) => ({
      month,
      orderCount: m.orders.size,
      units: m.units,
      revenueUsd: Number((m.revenueCents / 100).toFixed(2)),
    }));

  const topProducts = [...productMap.values()]
    .sort((a, b) => b.revenueCents - a.revenueCents || a.productId.localeCompare(b.productId))
    .slice(0, 10)
    .map((p) => ({
      productId: p.productId,
      productName: p.productName,
      units: p.units,
      revenueUsd: Number((p.revenueCents / 100).toFixed(2)),
    }));

  const topCustomers = [...customerMap.values()]
    .sort((a, b) => b.revenueCents - a.revenueCents || a.customerId.localeCompare(b.customerId))
    .slice(0, 10)
    .map((c) => ({
      customerId: c.customerId,
      customerName: c.customerName,
      orderCount: c.orders.size,
      revenueUsd: Number((c.revenueCents / 100).toFixed(2)),
    }));

  const totalRevenueUsd = Number((totalRevenueCents / 100).toFixed(2));
  const report: AggregatedSalesReport = {
    fiscalYear,
    totals: {
      orderCount: distinctOrders.size,
      lineItemCount: lines.length,
      totalUnits,
      totalRevenueUsd,
    },
    byMonth,
    topProducts,
    topCustomers,
  };

  const leadCustomer = topCustomers[0]?.customerName ?? "N/A";
  const leadProduct = topProducts[0]?.productName ?? "N/A";
  const summaryText =
    `FY ${fiscalYear} sales report: ${report.totals.orderCount} order(s), ` +
    `${report.totals.totalUnits} unit(s), $${totalRevenueUsd.toFixed(2)} USD total. ` +
    `Top customer: ${leadCustomer}; top product: ${leadProduct}.`;

  return { report, summaryText };
}

async function readOrdersPageForReport(
  db: SqlExecutor,
  orgId: string,
  fiscalYear: number,
  cursor: ReportPageCursor | null,
): Promise<{ rows: ReportLineRow[]; nextCursor: ReportPageCursor | null }> {
  const startDate = `${fiscalYear}-01-01`;
  const endDate = `${fiscalYear}-12-31`;

  const params: unknown[] = [orgId, startDate, endDate];
  let cursorSql = "";
  if (cursor) {
    cursorSql = `AND (o.order_date, o.order_id, oi.line_num) > ($4::date, $5, $6)`;
    params.push(cursor.orderDate, cursor.orderId, cursor.lineNum);
  }
  const limitParam = `$${params.length + 1}`;
  params.push(SALES_REPORT_PAGE_SIZE + 1);

  const res = await db.query<{
    order_id: string;
    order_date: string;
    line_num: number;
    customer_id: string;
    customer_name: string;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price_cents: number;
  }>(
    `
    SELECT
      o.order_id,
      o.order_date::text AS order_date,
      oi.line_num,
      c.customer_id,
      c.customer_name,
      p.product_id,
      p.product_name,
      oi.quantity,
      oi.unit_price_cents
    FROM public.orders o
    JOIN public.customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN public.products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE o.org_id = $1
      AND o.status <> 'cancelled'
      AND o.order_date >= $2::date
      AND o.order_date <= $3::date
      ${cursorSql}
    ORDER BY o.order_date ASC, o.order_id ASC, oi.line_num ASC
    LIMIT ${limitParam}
    `,
    params,
  );

  const hasMore = res.rows.length > SALES_REPORT_PAGE_SIZE;
  const pageRows = res.rows.slice(0, SALES_REPORT_PAGE_SIZE);
  const last = hasMore ? pageRows[pageRows.length - 1] : undefined;

  return {
    rows: pageRows.map((r) => ({
      orderId: r.order_id,
      orderDate: r.order_date,
      customerId: r.customer_id,
      customerName: r.customer_name,
      productId: r.product_id,
      productName: r.product_name,
      quantity: Number(r.quantity),
      unitPriceCents: Number(r.unit_price_cents),
    })),
    nextCursor: last
      ? {
          orderDate: last.order_date,
          orderId: last.order_id,
          lineNum: Number(last.line_num),
        }
      : null,
  };
}

async function markReportRefused(
  routerEnv: TenantRouterEnv,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  const tier = await resolveOrgTierFromDb(routerEnv, orgId);
  await routeForTenant(routerEnv, { orgId, tier }, async (db) => {
    await db.query(
      `
      UPDATE public.sales_reports
      SET
        status = 'refused',
        current_step = 'refused',
        refused_reason = $3,
        updated_at = NOW()
      WHERE org_id = $1 AND report_id = $2
      `,
      [orgId, reportId, reason],
    );
  });
}

/**
 * Durable Cloudflare Workflow generating year-end company sales reports across
 * paginated Neon reads, computation, durable sleep, and admin approval gate.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  WorkflowEnv,
  SalesReportWorkflowParams
> {
  async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ) {
    const { envelope, reportId, fiscalYear } = event.payload;
    const routerEnv = this.env as unknown as TenantRouterEnv;

    const initOutcome = await step.do("verify-starter-membership-and-init", async () => {
      const sharedConn = resolveSharedConnectionString(routerEnv);
      const starterTenant = await resolveTenantContext({
        d1: this.env.DB,
        sharedConnectionString: sharedConn,
        userId: envelope.userId,
        tokenOrgId: envelope.orgId,
      });

      if (!starterTenant) {
        await markReportRefused(
          routerEnv,
          envelope.orgId,
          reportId,
          "Authorization revoked: report starter is no longer a member of this company.",
        );
        return { allowed: false as const, tier: "shared" as const };
      }

      await routeForTenant(routerEnv, starterTenant, async (db) => {
        await db.query(
          `
          INSERT INTO public.sales_reports (
            org_id, report_id, user_id, fiscal_year, status, current_step
          )
          VALUES ($1, $2, $3, $4, 'running', 'load_orders')
          ON CONFLICT (org_id, report_id)
          DO UPDATE SET
            current_step = CASE
              WHEN public.sales_reports.status = 'running' THEN 'load_orders'
              ELSE public.sales_reports.current_step
            END,
            updated_at = NOW()
          `,
          [envelope.orgId, reportId, envelope.userId, fiscalYear],
        );
      });

      return { allowed: true as const, tier: starterTenant.tier };
    });

    if (!initOutcome.allowed) {
      return { reportId, status: "refused" as const };
    }

    const allLines: ReportLineRow[] = [];
    let cursor: ReportPageCursor | null = null;

    for (let page = 0; page < MAX_REPORT_PAGES; page++) {
      const pageResult: { rows: ReportLineRow[]; nextCursor: ReportPageCursor | null } =
        await step.do(`read-orders-page-${page}`, async () => {
          return routeForTenant(
            routerEnv,
            { orgId: envelope.orgId, tier: initOutcome.tier },
            (db) => readOrdersPageForReport(db, envelope.orgId, fiscalYear, cursor),
          );
        });

      allLines.push(...pageResult.rows);
      cursor = pageResult.nextCursor;
      if (!cursor) {
        break;
      }
    }

    const savedSummary = await step.do(
      "compute-and-save-draft-report",
      {
        retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
      },
      async () => {
        const { report, summaryText } = aggregateSalesReportLines(fiscalYear, allLines);
        await routeForTenant(
          routerEnv,
          { orgId: envelope.orgId, tier: initOutcome.tier },
          async (db) => {
            await db.query(
              `
              UPDATE public.sales_reports
              SET
                status = CASE WHEN status = 'running' THEN 'waiting_approval' ELSE status END,
                current_step = CASE WHEN status = 'running' THEN 'wait_for_approval' ELSE current_step END,
                report_data = $3::jsonb,
                summary_text = $4,
                updated_at = NOW()
              WHERE org_id = $1 AND report_id = $2
              `,
              [envelope.orgId, reportId, JSON.stringify(report), summaryText],
            );
          },
        );
        return { summaryText, orderCount: report.totals.orderCount };
      },
    );

    // Durable short pause (zero CPU) demonstrating step.sleep before waiting on human approval.
    await step.sleep("settle-report-snapshot", "2 seconds");

    let approvalEvent: { payload: ReportApprovalEventPayload } | null = null;
    try {
      approvalEvent = await step.waitForEvent<ReportApprovalEventPayload>(
        "wait-for-manager-approval",
        {
          type: REPORT_APPROVAL_EVENT_TYPE,
          timeout: "48 hours",
        },
      );
    } catch {
      await step.do("mark-approval-timed-out", async () => {
        await markReportRefused(
          routerEnv,
          envelope.orgId,
          reportId,
          "Approval timed out after 48 hours without an admin decision.",
        );
      });
      return { reportId, status: "refused" as const, reason: "Approval timed out." };
    }

    const publishResult = await step.do("verify-authority-and-publish", async () => {
      const payload = approvalEvent!.payload;
      if (!payload.approved) {
        const rejectReason =
          payload.reason?.trim() || "Report publication rejected by company admin.";
        await markReportRefused(routerEnv, envelope.orgId, reportId, rejectReason);
        return { status: "refused" as const, reason: rejectReason };
      }

      const sharedConn = resolveSharedConnectionString(routerEnv);
      const [starterTenant, approverTenant] = await Promise.all([
        resolveTenantContext({
          d1: this.env.DB,
          sharedConnectionString: sharedConn,
          userId: envelope.userId,
          tokenOrgId: envelope.orgId,
        }),
        resolveTenantContext({
          d1: this.env.DB,
          sharedConnectionString: sharedConn,
          userId: payload.approverUserId,
          tokenOrgId: envelope.orgId,
        }),
      ]);

      if (!starterTenant) {
        const reason =
          "Authorization revoked before publish: report starter is no longer a member of this company.";
        await markReportRefused(routerEnv, envelope.orgId, reportId, reason);
        return { status: "refused" as const, reason };
      }

      if (!approverTenant || !isAdminOrOwner(approverTenant.role)) {
        const reason = !approverTenant
          ? "Authorization revoked before publish: approver is no longer a member of this company."
          : `Authorization revoked before publish: approver role "${approverTenant.role}" is no longer admin or owner.`;
        await markReportRefused(routerEnv, envelope.orgId, reportId, reason);
        return { status: "refused" as const, reason };
      }

      await routeForTenant(routerEnv, approverTenant, async (db) => {
        await db.query(
          `
          UPDATE public.sales_reports
          SET
            status = 'published',
            current_step = 'completed',
            approved_by_user_id = $3,
            approved_at = COALESCE(approved_at, NOW()),
            published_at = COALESCE(published_at, NOW()),
            refused_reason = NULL,
            updated_at = NOW()
          WHERE org_id = $1 AND report_id = $2
          `,
          [envelope.orgId, reportId, approverTenant.userId],
        );
      });

      return {
        status: "published" as const,
        summaryText: savedSummary.summaryText,
        approvedByUserId: approverTenant.userId,
      };
    });

    return { reportId, ...publishResult };
  }
}

export async function startSalesReportJob(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  fiscalYear: number;
}): Promise<{
  reportId: string;
  orgId: string;
  orgName: string;
  fiscalYear: number;
  status: "running";
  currentStep: string;
}> {
  const reportId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const envelope = createTenantEnvelope(params.tenant);

  await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    await db.query(
      `
      INSERT INTO public.sales_reports (
        org_id, report_id, user_id, fiscal_year, status, current_step
      )
      VALUES ($1, $2, $3, $4, 'running', 'queued')
      `,
      [params.tenant.orgId, reportId, params.tenant.userId, params.fiscalYear],
    );
  });

  await params.workflow.create({
    id: reportId,
    params: {
      envelope,
      reportId,
      fiscalYear: params.fiscalYear,
    },
  });

  return {
    reportId,
    orgId: params.tenant.orgId,
    orgName: params.tenant.orgName,
    fiscalYear: params.fiscalYear,
    status: "running",
    currentStep: "queued",
  };
}

export async function getSalesReportStatus(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  reportId: string;
}) {
  const row = await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    const res = await db.query<{
      report_id: string;
      org_id: string;
      user_id: string;
      fiscal_year: number;
      status: "running" | "waiting_approval" | "published" | "refused" | "failed";
      current_step: string;
      report_data: Record<string, unknown> | string;
      summary_text: string;
      approved_by_user_id: string | null;
      approved_at: string | null;
      published_at: string | null;
      refused_reason: string | null;
      error_message: string | null;
      created_at: string;
    }>(
      `
      SELECT
        report_id,
        org_id,
        user_id,
        fiscal_year,
        status,
        current_step,
        report_data,
        summary_text,
        approved_by_user_id,
        approved_at::text AS approved_at,
        published_at::text AS published_at,
        refused_reason,
        error_message,
        created_at::text AS created_at
      FROM public.sales_reports
      WHERE org_id = $1 AND report_id = $2
      LIMIT 1
      `,
      [params.tenant.orgId, params.reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return null;
  }

  let workflowStatus: string | null = null;
  let workflowError: string | null = null;
  try {
    const instance = await params.workflow.get(params.reportId);
    const live = await instance.status();
    workflowStatus = live.status;
    workflowError = live.error?.message ?? null;
  } catch {
    // Instance metadata may be unavailable locally or after retention expires; Postgres holds durable truth.
  }

  const parsedReport =
    typeof row.report_data === "string"
      ? (JSON.parse(row.report_data || "{}") as Record<string, unknown>)
      : row.report_data ?? {};

  return {
    reportId: row.report_id,
    orgId: row.org_id,
    startedByUserId: row.user_id,
    fiscalYear: Number(row.fiscal_year),
    status: row.status,
    currentStep: row.current_step,
    workflowStatus,
    workflowError,
    summaryText: row.summary_text,
    reportData: parsedReport,
    approvedByUserId: row.approved_by_user_id,
    approvedAt: row.approved_at,
    publishedAt: row.published_at,
    refusedReason: row.refused_reason,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

export async function approveSalesReportJob(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  reportId: string;
  approved: boolean;
  reason?: string;
}): Promise<
  | {
      ok: true;
      reportId: string;
      orgId: string;
      eventSent: true;
      approved: boolean;
      approverUserId: string;
    }
  | { ok: false; error: string }
> {
  if (!isAdminOrOwner(params.tenant.role)) {
    return {
      ok: false,
      error: `403 Forbidden: Only company admins or owners can approve sales reports. Your role in "${params.tenant.orgName}" is "${params.tenant.role}".`,
    };
  }

  const existing = await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    const res = await db.query<{ status: string }>(
      `
      SELECT status
      FROM public.sales_reports
      WHERE org_id = $1 AND report_id = $2
      LIMIT 1
      `,
      [params.tenant.orgId, params.reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!existing) {
    return {
      ok: false,
      error: `Sales report "${params.reportId}" was not found for "${params.tenant.orgName}".`,
    };
  }

  if (existing.status === "published" || existing.status === "refused") {
    return {
      ok: false,
      error: `Sales report "${params.reportId}" is already finalized with status "${existing.status}".`,
    };
  }

  const instance = await params.workflow.get(params.reportId);
  await instance.sendEvent({
    type: REPORT_APPROVAL_EVENT_TYPE,
    payload: {
      approved: params.approved,
      approverUserId: params.tenant.userId,
      approverEmail: params.tenant.email,
      reason: params.reason,
    },
  });

  return {
    ok: true,
    reportId: params.reportId,
    orgId: params.tenant.orgId,
    eventSent: true,
    approved: params.approved,
    approverUserId: params.tenant.userId,
  };
}
