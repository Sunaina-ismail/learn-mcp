import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import * as z from "zod";
import { getOrgPlanFromDb, type BillingPlanId } from "./billing";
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
export const LARGE_REPORT_CONFIRM_EVENT_TYPE = "large-report-confirm";
export const LARGE_REPORT_INPUT_KEY = "confirm_large_report";

export type SalesReportStatus =
  | "running"
  | "waiting_input"
  | "waiting_approval"
  | "published"
  | "refused"
  | "cancelled"
  | "failed";

export const StartSalesReportInputSchema = z.object({
  fiscalYear: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Calendar/fiscal end year to aggregate (defaults to current UTC year)."),
  months: z
    .number()
    .int()
    .min(1)
    .max(36)
    .optional()
    .describe("Number of months ending in Dec of fiscalYear (defaults to 12). Values > 12 require confirmation."),
});

export const GenerateSalesReportInputSchema = z.object({
  fiscalYear: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Calendar/fiscal end year to aggregate (defaults to current UTC year)."),
  months: z
    .number()
    .int()
    .min(1)
    .max(36)
    .optional()
    .describe("Number of months to aggregate ending in Dec of fiscalYear (defaults to 12). Year-long (>=12mo) runs require cost confirmation."),
  requireApproval: z
    .boolean()
    .optional()
    .describe("Set true to pause for admin approve_report before completing (defaults to false for direct MCP Tasks)."),
  confirmText: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Two-call fallback confirmation phrase (FY<fiscalYear>-<months>M) for >=12-month reports."),
  confirmationToken: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe("Two-call fallback HMAC-sealed confirmationToken returned for >=12-month reports."),
});

export const GetReportStatusInputSchema = z.object({
  reportId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Report ID / Task ID (Workflow instance ID) returned by generate_sales_report or start_sales_report."),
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
  readonly months?: number;
  readonly requireApproval?: boolean;
  readonly startedOnPlan?: BillingPlanId;
}

export interface ReportApprovalEventPayload {
  readonly approved: boolean;
  readonly approverUserId: string;
  readonly approverEmail: string;
  readonly reason?: string;
}

export interface LargeReportConfirmEventPayload {
  readonly confirmed: boolean;
  readonly responderUserId: string;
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

/**
 * Compute inclusive [startDate, endDate] ISO bounds ending Dec 31 of fiscalYear
 * across the requested number of months (default 12 = Jan 1..Dec 31).
 */
export function computeReportDateWindow(
  fiscalYear: number,
  months = 12,
): { startDate: string; endDate: string; months: number } {
  const safeMonths = Math.max(1, Math.min(36, Math.trunc(months)));
  const endDate = `${fiscalYear}-12-31`;
  const startMonthUtc = new Date(Date.UTC(fiscalYear, 11 - (safeMonths - 1), 1));
  const y = startMonthUtc.getUTCFullYear();
  const m = String(startMonthUtc.getUTCMonth() + 1).padStart(2, "0");
  return {
    startDate: `${y}-${m}-01`,
    endDate,
    months: safeMonths,
  };
}

async function countOrdersForReport(
  db: SqlExecutor,
  orgId: string,
  startDate: string,
  endDate: string,
): Promise<{ orderCount: number; lineCount: number }> {
  const res = await db.query<{ order_count: string; line_count: string }>(
    `
    SELECT
      COUNT(DISTINCT o.order_id)::text AS order_count,
      COUNT(oi.line_num)::text AS line_count
    FROM public.orders o
    JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND o.status <> 'cancelled'
      AND o.order_date >= $2::date
      AND o.order_date <= $3::date
    `,
    [orgId, startDate, endDate],
  );
  const row = res.rows[0];
  return {
    orderCount: Number(row?.order_count ?? 0),
    lineCount: Number(row?.line_count ?? 0),
  };
}

async function readOrdersPageForReport(
  db: SqlExecutor,
  orgId: string,
  startDate: string,
  endDate: string,
  cursor: ReportPageCursor | null,
): Promise<{ rows: ReportLineRow[]; nextCursor: ReportPageCursor | null }> {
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

async function markReportTerminalState(
  routerEnv: TenantRouterEnv,
  orgId: string,
  reportId: string,
  status: "refused" | "cancelled" | "failed",
  reason: string,
): Promise<void> {
  const tier = await resolveOrgTierFromDb(routerEnv, orgId);
  await routeForTenant(routerEnv, { orgId, tier }, async (db) => {
    await db.query(
      `
      UPDATE public.sales_reports
      SET
        status = $3,
        current_step = $3,
        progress_message = $4,
        refused_reason = CASE WHEN $3 IN ('refused', 'cancelled') THEN $4 ELSE refused_reason END,
        error_message = CASE WHEN $3 = 'failed' THEN $4 ELSE error_message END,
        input_request_key = NULL,
        input_requests = NULL,
        updated_at = NOW()
      WHERE org_id = $1 AND report_id = $2
      `,
      [orgId, reportId, status, reason],
    );
  });
}

/**
 * Durable Cloudflare Workflow generating company sales reports across
 * paginated Neon reads, optional large-range input_required confirmation,
 * progress reporting, computation, durable sleep, and optional approval gate.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  WorkflowEnv,
  SalesReportWorkflowParams
> {
  async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ) {
    const {
      envelope,
      reportId,
      fiscalYear,
      months = 12,
      requireApproval = true,
      startedOnPlan,
    } = event.payload;
    const window = computeReportDateWindow(fiscalYear, months);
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
        await markReportTerminalState(
          routerEnv,
          envelope.orgId,
          reportId,
          "refused",
          "Authorization revoked: report starter is no longer a member of this company.",
        );
        return { allowed: false as const, tier: "shared" as const };
      }

      if (startedOnPlan && startedOnPlan !== "free") {
        const currentPlan = await getOrgPlanFromDb(routerEnv, envelope.orgId);
        if (currentPlan.plan === "free") {
          await markReportTerminalState(
            routerEnv,
            envelope.orgId,
            reportId,
            "refused",
            `Subscription cancelled or downgraded to free before workflow execution (started on "${startedOnPlan}").`,
          );
          return { allowed: false as const, tier: starterTenant.tier };
        }
      }

      await routeForTenant(routerEnv, starterTenant, async (db) => {
        await db.query(
          `
          INSERT INTO public.sales_reports (
            org_id, report_id, user_id, fiscal_year, range_months, status, current_step, progress_percent, progress_message
          )
          VALUES ($1, $2, $3, $4, $5, 'running', 'load_orders', 10, 'Verified membership and starting sales report workflow.')
          ON CONFLICT (org_id, report_id)
          DO UPDATE SET
            current_step = CASE
              WHEN public.sales_reports.status = 'running' THEN 'load_orders'
              ELSE public.sales_reports.current_step
            END,
            progress_percent = CASE
              WHEN public.sales_reports.status = 'running' THEN GREATEST(public.sales_reports.progress_percent, 10)
              ELSE public.sales_reports.progress_percent
            END,
            progress_message = CASE
              WHEN public.sales_reports.status = 'running' THEN 'Verified membership and starting sales report workflow.'
              ELSE public.sales_reports.progress_message
            END,
            updated_at = NOW()
          `,
          [envelope.orgId, reportId, envelope.userId, fiscalYear, window.months],
        );
      });

      return { allowed: true as const, tier: starterTenant.tier };
    });

    if (!initOutcome.allowed) {
      return { reportId, status: "refused" as const };
    }

    if (window.months > 12) {
      await step.do("request-large-report-confirmation", async () => {
        await routeForTenant(
          routerEnv,
          { orgId: envelope.orgId, tier: initOutcome.tier },
          async (db) => {
            const counts = await countOrdersForReport(
              db,
              envelope.orgId,
              window.startDate,
              window.endDate,
            );
            const message =
              `This report spans ${window.months} months (${window.startDate} to ${window.endDate}) ` +
              `covering ${counts.orderCount} order(s) and ${counts.lineCount} line item(s). ` +
              `Running this large multi-year report consumes 10 units (10% of the Free 100-unit monthly limit, or 1% of Pro 1,000 units). Confirm to proceed.`;
            const inputRequests = {
              [LARGE_REPORT_INPUT_KEY]: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message,
                  requestedSchema: {
                    type: "object",
                    properties: {
                      confirm: {
                        type: "boolean",
                        title: "Confirm large multi-year sales report",
                        default: true,
                      },
                    },
                    required: ["confirm"],
                  },
                },
              },
            };

            await db.query(
              `
              UPDATE public.sales_reports
              SET
                status = CASE WHEN status = 'running' THEN 'waiting_input' ELSE status END,
                current_step = CASE WHEN status = 'running' THEN 'wait_for_large_report_confirmation' ELSE current_step END,
                progress_percent = CASE WHEN status = 'running' THEN 20 ELSE progress_percent END,
                progress_message = $3,
                input_request_key = $4,
                input_requests = $5::jsonb,
                updated_at = NOW()
              WHERE org_id = $1 AND report_id = $2
              `,
              [
                envelope.orgId,
                reportId,
                message,
                LARGE_REPORT_INPUT_KEY,
                JSON.stringify(inputRequests),
              ],
            );
          },
        );
      });

      let confirmEvent: { payload: LargeReportConfirmEventPayload } | null = null;
      try {
        confirmEvent = await step.waitForEvent<LargeReportConfirmEventPayload>(
          "wait-for-large-report-confirmation",
          {
            type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
            timeout: "48 hours",
          },
        );
      } catch {
        await step.do("mark-large-report-input-timed-out", async () => {
          await markReportTerminalState(
            routerEnv,
            envelope.orgId,
            reportId,
            "cancelled",
            "Large report confirmation timed out after 48 hours without client input.",
          );
        });
        return { reportId, status: "cancelled" as const };
      }

      const confirmOutcome = await step.do(
        "verify-starter-after-input-and-continue",
        async () => {
          const sharedConn = resolveSharedConnectionString(routerEnv);
          const starterTenant = await resolveTenantContext({
            d1: this.env.DB,
            sharedConnectionString: sharedConn,
            userId: envelope.userId,
            tokenOrgId: envelope.orgId,
          });

          if (!starterTenant) {
            const reason =
              "Authorization revoked while waiting for input: task starter is no longer a member of this company.";
            await markReportTerminalState(
              routerEnv,
              envelope.orgId,
              reportId,
              "cancelled",
              reason,
            );
            return { proceed: false as const, status: "cancelled" as const, reason };
          }

          if (startedOnPlan && startedOnPlan !== "free") {
            const currentPlan = await getOrgPlanFromDb(routerEnv, envelope.orgId);
            if (currentPlan.plan === "free") {
              const reason =
                `Subscription cancelled or downgraded to free while waiting for input (started on "${startedOnPlan}").`;
              await markReportTerminalState(
                routerEnv,
                envelope.orgId,
                reportId,
                "refused",
                reason,
              );
              return { proceed: false as const, status: "refused" as const, reason };
            }
          }

          const payload = confirmEvent!.payload;
          if (!payload.confirmed) {
            const reason =
              payload.reason?.trim() || "Large report cancelled by user via tasks/update.";
            await markReportTerminalState(
              routerEnv,
              envelope.orgId,
              reportId,
              "cancelled",
              reason,
            );
            return { proceed: false as const, status: "cancelled" as const, reason };
          }

          await routeForTenant(routerEnv, starterTenant, async (db) => {
            await db.query(
              `
              UPDATE public.sales_reports
              SET
                status = 'running',
                current_step = 'load_orders',
                progress_percent = 30,
                progress_message = 'Confirmation received. Loading company order history...',
                input_request_key = NULL,
                input_requests = NULL,
                updated_at = NOW()
              WHERE org_id = $1 AND report_id = $2
              `,
              [envelope.orgId, reportId],
            );
          });

          return { proceed: true as const };
        },
      );

      if (!confirmOutcome.proceed) {
        return { reportId, status: confirmOutcome.status, reason: confirmOutcome.reason };
      }
    }

    const allLines: ReportLineRow[] = [];
    let cursor: ReportPageCursor | null = null;

    for (let page = 0; page < MAX_REPORT_PAGES; page++) {
      const pageResult: { rows: ReportLineRow[]; nextCursor: ReportPageCursor | null } =
        await step.do(`read-orders-page-${page}`, async () => {
          return routeForTenant(
            routerEnv,
            { orgId: envelope.orgId, tier: initOutcome.tier },
            async (db) => {
              const res = await readOrdersPageForReport(
                db,
                envelope.orgId,
                window.startDate,
                window.endDate,
                cursor,
              );
              const pct = Math.min(75, 35 + (page + 1) * 10);
              const loadedSoFar = allLines.length + res.rows.length;
              await db.query(
                `
                UPDATE public.sales_reports
                SET
                  progress_percent = GREATEST(progress_percent, $3),
                  progress_message = $4,
                  updated_at = NOW()
                WHERE org_id = $1 AND report_id = $2 AND status = 'running'
                `,
                [
                  envelope.orgId,
                  reportId,
                  pct,
                  `Loaded ${loadedSoFar} line item(s) across ${page + 1} page(s)...`,
                ],
              );
              return res;
            },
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
        const nextStatus = requireApproval ? "waiting_approval" : "published";
        const nextStep = requireApproval ? "wait_for_approval" : "completed";
        const nextProgress = requireApproval ? 85 : 100;
        const nextMessage = requireApproval
          ? "Draft sales report computed. Waiting for admin approval."
          : summaryText;

        await routeForTenant(
          routerEnv,
          { orgId: envelope.orgId, tier: initOutcome.tier },
          async (db) => {
            if (requireApproval) {
              await db.query(
                `
                UPDATE public.sales_reports
                SET
                  status = CASE WHEN status = 'running' THEN 'waiting_approval' ELSE status END,
                  current_step = CASE WHEN status = 'running' THEN 'wait_for_approval' ELSE current_step END,
                  progress_percent = $5,
                  progress_message = $6,
                  report_data = $3::jsonb,
                  summary_text = $4,
                  updated_at = NOW()
                WHERE org_id = $1 AND report_id = $2
                `,
                [
                  envelope.orgId,
                  reportId,
                  JSON.stringify(report),
                  summaryText,
                  nextProgress,
                  nextMessage,
                ],
              );
            } else {
              await db.query(
                `
                UPDATE public.sales_reports
                SET
                  status = $5,
                  current_step = $6,
                  progress_percent = $7,
                  progress_message = $8,
                  report_data = $3::jsonb,
                  summary_text = $4,
                  approved_by_user_id = COALESCE(approved_by_user_id, $9),
                  approved_at = COALESCE(approved_at, NOW()),
                  published_at = COALESCE(published_at, NOW()),
                  updated_at = NOW()
                WHERE org_id = $1 AND report_id = $2
                `,
                [
                  envelope.orgId,
                  reportId,
                  JSON.stringify(report),
                  summaryText,
                  nextStatus,
                  nextStep,
                  nextProgress,
                  nextMessage,
                  envelope.userId,
                ],
              );
            }
          },
        );
        return { summaryText, orderCount: report.totals.orderCount };
      },
    );

    if (!requireApproval) {
      return {
        reportId,
        status: "published" as const,
        summaryText: savedSummary.summaryText,
      };
    }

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
        await markReportTerminalState(
          routerEnv,
          envelope.orgId,
          reportId,
          "refused",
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
        await markReportTerminalState(
          routerEnv,
          envelope.orgId,
          reportId,
          "refused",
          rejectReason,
        );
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
        await markReportTerminalState(
          routerEnv,
          envelope.orgId,
          reportId,
          "refused",
          reason,
        );
        return { status: "refused" as const, reason };
      }

      if (!approverTenant || !isAdminOrOwner(approverTenant.role)) {
        const reason = !approverTenant
          ? "Authorization revoked before publish: approver is no longer a member of this company."
          : `Authorization revoked before publish: approver role "${approverTenant.role}" is no longer admin or owner.`;
        await markReportTerminalState(
          routerEnv,
          envelope.orgId,
          reportId,
          "refused",
          reason,
        );
        return { status: "refused" as const, reason };
      }

      if (startedOnPlan && startedOnPlan !== "free") {
        const currentPlan = await getOrgPlanFromDb(routerEnv, envelope.orgId);
        if (currentPlan.plan === "free") {
          const reason =
            `Subscription cancelled or downgraded to free before publish (started on "${startedOnPlan}").`;
          await markReportTerminalState(
            routerEnv,
            envelope.orgId,
            reportId,
            "refused",
            reason,
          );
          return { status: "refused" as const, reason };
        }
      }

      await routeForTenant(routerEnv, approverTenant, async (db) => {
        await db.query(
          `
          UPDATE public.sales_reports
          SET
            status = 'published',
            current_step = 'completed',
            progress_percent = 100,
            progress_message = COALESCE(NULLIF(summary_text, ''), 'Published sales report.'),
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
  months?: number;
  requireApproval?: boolean;
  startedOnPlan?: BillingPlanId;
}): Promise<{
  reportId: string;
  orgId: string;
  orgName: string;
  fiscalYear: number;
  months: number;
  status: "running";
  currentStep: string;
  progressPercent: number;
  progressMessage: string;
  createdAt: string;
}> {
  const reportId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const envelope = createTenantEnvelope(params.tenant);
  const window = computeReportDateWindow(params.fiscalYear, params.months ?? 12);
  const requireApproval = params.requireApproval ?? true;
  const startedOnPlan =
    params.startedOnPlan ?? (await getOrgPlanFromDb(params.routerEnv, params.tenant.orgId)).plan;
  const createdAt = new Date().toISOString();
  const progressMessage =
    window.months > 12
      ? `Queued ${window.months}-month sales report (large-range confirmation required).`
      : `Queued FY ${params.fiscalYear} sales report workflow.`;

  await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    await db.query(
      `
      INSERT INTO public.sales_reports (
        org_id, report_id, user_id, fiscal_year, range_months, status, current_step, progress_percent, progress_message
      )
      VALUES ($1, $2, $3, $4, $5, 'running', 'queued', 5, $6)
      `,
      [
        params.tenant.orgId,
        reportId,
        params.tenant.userId,
        params.fiscalYear,
        window.months,
        progressMessage,
      ],
    );
  });

  await params.workflow.create({
    id: reportId,
    params: {
      envelope,
      reportId,
      fiscalYear: params.fiscalYear,
      months: window.months,
      requireApproval,
      startedOnPlan,
    },
  });

  return {
    reportId,
    orgId: params.tenant.orgId,
    orgName: params.tenant.orgName,
    fiscalYear: params.fiscalYear,
    months: window.months,
    status: "running",
    currentStep: "queued",
    progressPercent: 5,
    progressMessage,
    createdAt,
  };
}

export interface SalesReportStatusRecord {
  reportId: string;
  orgId: string;
  startedByUserId: string;
  fiscalYear: number;
  months: number;
  status: SalesReportStatus;
  currentStep: string;
  progressPercent: number;
  progressMessage: string;
  inputRequestKey: string | null;
  inputRequests: Record<string, unknown> | null;
  workflowStatus: string | null;
  workflowError: string | null;
  summaryText: string;
  reportData: Record<string, unknown>;
  approvedByUserId: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  refusedReason: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function getSalesReportStatus(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  reportId: string;
}): Promise<SalesReportStatusRecord | null> {
  const row = await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    const res = await db.query<{
      report_id: string;
      org_id: string;
      user_id: string;
      fiscal_year: number;
      range_months: number;
      status: SalesReportStatus;
      current_step: string;
      progress_percent: number;
      progress_message: string;
      input_request_key: string | null;
      input_requests: Record<string, unknown> | string | null;
      report_data: Record<string, unknown> | string;
      summary_text: string;
      approved_by_user_id: string | null;
      approved_at: string | null;
      published_at: string | null;
      refused_reason: string | null;
      error_message: string | null;
      created_at: string;
      updated_at: string | null;
    }>(
      `
      SELECT
        report_id,
        org_id,
        user_id,
        fiscal_year,
        range_months,
        status,
        current_step,
        progress_percent,
        progress_message,
        input_request_key,
        input_requests,
        report_data,
        summary_text,
        approved_by_user_id,
        approved_at::text AS approved_at,
        published_at::text AS published_at,
        refused_reason,
        error_message,
        created_at::text AS created_at,
        updated_at::text AS updated_at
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

  let effectiveStatus = row.status;
  if (
    workflowStatus === "terminated" &&
    (row.status === "running" || row.status === "waiting_input" || row.status === "waiting_approval")
  ) {
    effectiveStatus = "cancelled";
  } else if (
    workflowStatus === "errored" &&
    (row.status === "running" || row.status === "waiting_input" || row.status === "waiting_approval")
  ) {
    effectiveStatus = "failed";
  }

  const parsedReport =
    typeof row.report_data === "string"
      ? (JSON.parse(row.report_data || "{}") as Record<string, unknown>)
      : row.report_data ?? {};

  const parsedInputRequests =
    row.input_requests == null
      ? null
      : typeof row.input_requests === "string"
        ? (JSON.parse(row.input_requests || "null") as Record<string, unknown> | null)
        : row.input_requests;

  return {
    reportId: row.report_id,
    orgId: row.org_id,
    startedByUserId: row.user_id,
    fiscalYear: Number(row.fiscal_year),
    months: Number(row.range_months ?? 12),
    status: effectiveStatus,
    currentStep: row.current_step,
    progressPercent: Number(row.progress_percent ?? 0),
    progressMessage: row.progress_message ?? "",
    inputRequestKey: row.input_request_key ?? null,
    inputRequests: parsedInputRequests,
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
    updatedAt: row.updated_at ?? row.created_at,
  };
}

export async function confirmLargeReportJob(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  d1: D1Database;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  reportId: string;
  confirmed: boolean;
  reason?: string;
}): Promise<
  | { ok: true; status: "updated" | "cancelled"; reason?: string }
  | { ok: false; code: "not_found" | "conflict"; error: string }
> {
  const existing = await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    const res = await db.query<{ status: SalesReportStatus; user_id: string }>(
      `
      SELECT status, user_id
      FROM public.sales_reports
      WHERE org_id = $1 AND report_id = $2
      LIMIT 1
      `,
      [params.tenant.orgId, params.reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!existing || existing.user_id !== params.tenant.userId) {
    return {
      ok: false,
      code: "not_found",
      error: `Task "${params.reportId}" was not found for this user and company.`,
    };
  }

  if (existing.status !== "waiting_input") {
    return {
      ok: false,
      code: "conflict",
      error: `Task "${params.reportId}" is not awaiting input (current status: ${existing.status}).`,
    };
  }

  // Runtime membership check before continuing work from input_required.
  const sharedConn = resolveSharedConnectionString(params.routerEnv);
  const liveTenant = await resolveTenantContext({
    d1: params.d1,
    sharedConnectionString: sharedConn,
    userId: existing.user_id,
    tokenOrgId: params.tenant.orgId,
  });

  const instance = await params.workflow.get(params.reportId);

  if (!liveTenant) {
    const revokedReason =
      "Authorization revoked while waiting for input: task starter is no longer a member of this company.";
    try {
      await instance.terminate();
    } catch {
      // Ignore if workflow already terminated.
    }
    await markReportTerminalState(
      params.routerEnv,
      params.tenant.orgId,
      params.reportId,
      "cancelled",
      revokedReason,
    );
    return { ok: true, status: "cancelled", reason: revokedReason };
  }

  await instance.sendEvent({
    type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
    payload: {
      confirmed: params.confirmed,
      responderUserId: params.tenant.userId,
      reason: params.reason,
    },
  });

  return { ok: true, status: "updated" };
}

export async function cancelSalesReportJob(params: {
  workflow: Workflow<SalesReportWorkflowParams>;
  routerEnv: TenantRouterEnv;
  tenant: TenantContext;
  reportId: string;
  reason?: string;
}): Promise<
  | { ok: true; alreadyTerminal: boolean }
  | { ok: false; code: "not_found"; error: string }
> {
  const existing = await routeForTenant(params.routerEnv, params.tenant, async (db) => {
    const res = await db.query<{ status: SalesReportStatus; user_id: string }>(
      `
      SELECT status, user_id
      FROM public.sales_reports
      WHERE org_id = $1 AND report_id = $2
      LIMIT 1
      `,
      [params.tenant.orgId, params.reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!existing || existing.user_id !== params.tenant.userId) {
    return {
      ok: false,
      code: "not_found",
      error: `Task "${params.reportId}" was not found for this user and company.`,
    };
  }

  const terminalStatuses = new Set<SalesReportStatus>([
    "published",
    "refused",
    "cancelled",
    "failed",
  ]);
  if (terminalStatuses.has(existing.status)) {
    return { ok: true, alreadyTerminal: true };
  }

  try {
    const instance = await params.workflow.get(params.reportId);
    await instance.terminate();
  } catch {
    // Cooperative cancellation: terminate if running; still mark task cancelled in durable DB.
  }

  const cancelReason = params.reason?.trim() || "Task cancelled by client via tasks/cancel.";
  await markReportTerminalState(
    params.routerEnv,
    params.tenant.orgId,
    params.reportId,
    "cancelled",
    cancelReason,
  );

  return { ok: true, alreadyTerminal: false };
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

  if (existing.status === "published" || existing.status === "refused" || existing.status === "cancelled") {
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
