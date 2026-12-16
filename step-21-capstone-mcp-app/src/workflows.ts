import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { isManagerOrOwner } from "./company";
import { forTenant } from "./db";
import { resolveWorkerConnectionString, type TenantRouterEnv } from "./router";
import { resolveTenantContext, type TenantEnvelope } from "./tenant";

export const PO_DECISION_EVENT_TYPE = "po-decision";
export const PO_DELIVERY_EVENT_TYPE = "po-delivery";

export function isWaitForEventTimeoutError(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  return name === "WorkflowTimeoutError" || /timeout|timed\s*out/i.test(`${name} ${message}`);
}

export interface PoWorkflowParams {
  readonly envelope: TenantEnvelope;
  readonly poId: string;
}

export interface PoDecisionEventPayload {
  readonly approved: boolean;
  readonly actorUserId: string;
  readonly reason?: string;
}

export interface PoDeliveryEventPayload {
  readonly receivedByUserId: string;
}

/**
 * Multi-step durable Cloudflare Workflow for high-value Purchase Orders:
 * 1) Records workflow instance ID on `purchase_orders`
 * 2) Waits for manager decision (`po-decision`, up to 7 days)
 * 3) Re-reads approver's live D1 role AND requester's live company membership at step execution time
 * 4) If approved, waits for delivery confirmation (`po-delivery`) and marks reminder_sent_at if overdue
 */
export class PurchaseOrderApprovalWorkflow extends WorkflowEntrypoint<Env, PoWorkflowParams> {
  override async run(
    event: WorkflowEvent<PoWorkflowParams>,
    step: WorkflowStep,
  ): Promise<{ status: string; poId: string }> {
    const { envelope, poId } = event.payload;
    const routerEnv = this.env as unknown as TenantRouterEnv;

    await step.do("bind-workflow-instance", async () => {
      const connStr = resolveWorkerConnectionString(routerEnv);
      if (!connStr) return;
      await forTenant(connStr, envelope.orgId, async (db) => {
        await db.query(
          `UPDATE public.purchase_orders SET workflow_instance_id = $3 WHERE org_id = $1 AND po_id = $2`,
          [envelope.orgId, poId, event.instanceId],
        );
      });
    });

    let decision: PoDecisionEventPayload | null = null;
    try {
      const ev = await step.waitForEvent<PoDecisionEventPayload>(
        "wait-manager-approval",
        { type: PO_DECISION_EVENT_TYPE, timeout: "7 days" },
      );
      decision = ev.payload;
    } catch (error) {
      if (!isWaitForEventTimeoutError(error)) {
        throw error;
      }
      await step.do("expire-unapproved-po", async () => {
        const connStr = resolveWorkerConnectionString(routerEnv);
        if (!connStr) return;
        await forTenant(connStr, envelope.orgId, async (db) => {
          await db.query(
            `UPDATE public.purchase_orders SET status = 'cancelled' WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'`,
            [envelope.orgId, poId],
          );
        });
      });
      return { status: "expired_cancelled", poId };
    }

    const verifiedStatus = await step.do("reverify-authority-and-apply", async () => {
      const connStr = resolveWorkerConnectionString(routerEnv);
      if (!connStr) return "missing_db";

      // Check creator is still an active company member; cancel if requester left.
      const creatorLive = await resolveTenantContext({
        d1: this.env.DB,
        userId: envelope.userId,
        tokenOrgId: envelope.orgId,
      });
      if (!creatorLive) {
        await forTenant(connStr, envelope.orgId, async (db) => {
          await db.query(
            `UPDATE public.purchase_orders SET status = 'cancelled', notes = notes || ' [Auto-cancelled: requester left company]' WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'`,
            [envelope.orgId, poId],
          );
        });
        return "cancelled_creator_left";
      }

      // Re-check approver's live D1 manager role right before applying approval.
      const approverLive = await resolveTenantContext({
        d1: this.env.DB,
        userId: decision!.actorUserId,
        tokenOrgId: envelope.orgId,
      });
      if (!approverLive || !isManagerOrOwner(approverLive.role)) {
        await forTenant(connStr, envelope.orgId, async (db) => {
          await db.query(
            `UPDATE public.purchase_orders SET status = 'rejected', approved_by = $3 WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'`,
            [envelope.orgId, poId, decision!.actorUserId],
          );
        });
        return "refused_approver_demoted";
      }

      const nextStatus = decision!.approved ? "approved" : "rejected";
      await forTenant(connStr, envelope.orgId, async (db) => {
        await db.query(
          `
          UPDATE public.purchase_orders
          SET status = $3,
              approved_by = $4,
              approved_at = CASE WHEN $3 = 'approved' THEN NOW() ELSE approved_at END
          WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'
          `,
          [envelope.orgId, poId, nextStatus, approverLive.userId],
        );
      });
      return nextStatus;
    });

    if (verifiedStatus !== "approved") {
      return { status: verifiedStatus, poId };
    }

    try {
      await step.waitForEvent<PoDeliveryEventPayload>("wait-delivery-receipt", {
        type: PO_DELIVERY_EVENT_TYPE,
        timeout: "5 days",
      });
      return { status: "received", poId };
    } catch (error) {
      if (!isWaitForEventTimeoutError(error)) {
        throw error;
      }
      await step.do("flag-overdue-delivery-reminder", async () => {
        const connStr = resolveWorkerConnectionString(routerEnv);
        if (!connStr) return;
        await forTenant(connStr, envelope.orgId, async (db) => {
          await db.query(
            `UPDATE public.purchase_orders SET reminder_sent_at = NOW() WHERE org_id = $1 AND po_id = $2 AND status = 'approved'`,
            [envelope.orgId, poId],
          );
        });
      });
      return { status: "overdue_reminder_recorded", poId };
    }
  }
}
