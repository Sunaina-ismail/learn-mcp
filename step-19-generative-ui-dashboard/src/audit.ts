import { routeForTenant, type TenantRouterEnv } from "./router";
import { redactSecrets } from "./security";
import type { IsolationTier } from "./tenant";

export type AuditActorType = "user" | "service";

export type AuditOutcome =
  | "allowed"
  | "denied"
  | "confirmation_required"
  | "error"
  | "service_run";

export interface AuditActor {
  orgId: string;
  actorId: string;
  actorType: AuditActorType;
  role: string;
  requestId: string;
  tier?: IsolationTier;
}

export interface AuditRecordInput {
  actor: AuditActor;
  tool: string;
  outcome: AuditOutcome;
  reasonCode: string;
  durationMs: number;
  detail?: string;
}

export interface AuditLogEntry {
  auditId: string;
  orgId: string;
  actorId: string;
  actorType: AuditActorType;
  role: string;
  toolName: string;
  requestId: string;
  outcome: AuditOutcome;
  reasonCode: string;
  durationMs: number;
  createdAt: string;
}

/**
 * Least-privilege service identity used when background maintenance runs
 * with no signed-in human behind it (e.g. draft expiration cleanup).
 */
export function serviceActorForOrg(
  orgId: string,
  serviceId = "service:draft-gc",
  requestId = `svc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
): AuditActor {
  return {
    orgId,
    actorId: serviceId,
    actorType: "service",
    role: "service:least-scope",
    requestId,
    tier: "shared",
  };
}

/**
 * Emits a sanitized structured JSON audit record (`kind: "mcp_audit"`) containing
 * only actor ID/type, orgId, role, tool, outcome, reasonCode, and timing —
 * NEVER secrets, raw tokens, CSV bodies, or personal contact fields.
 */
export function emitStructuredAuditLog(input: AuditRecordInput): {
  kind: "mcp_audit";
  auditId: string;
  timestamp: string;
  orgId: string;
  actorId: string;
  actorType: AuditActorType;
  role: string;
  tool: string;
  requestId: string;
  outcome: AuditOutcome;
  reasonCode: string;
  durationMs: number;
  detail?: string;
} {
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const entry = {
    kind: "mcp_audit" as const,
    auditId,
    timestamp: new Date().toISOString(),
    orgId: input.actor.orgId,
    actorId: input.actor.actorId,
    actorType: input.actor.actorType,
    role: input.actor.role,
    tool: input.tool,
    requestId: input.actor.requestId,
    outcome: input.outcome,
    reasonCode: redactSecrets(input.reasonCode).slice(0, 80),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    ...(input.detail ? { detail: redactSecrets(input.detail).slice(0, 160) } : {}),
  };

  console.log(JSON.stringify(entry));
  return entry;
}

/**
 * Writes structured JSON audit output AND persists an append-only audit row in
 * Postgres `public.audit_logs` under Forced RLS when `routerEnv` is configured.
 * Failures to persist (for example in offline unit mocks) never crash the tool call.
 */
export async function recordAuditEvent(
  input: AuditRecordInput,
  routerEnv?: TenantRouterEnv,
): Promise<string> {
  const emitted = emitStructuredAuditLog(input);
  if (!routerEnv || !input.actor.orgId.trim()) {
    return emitted.auditId;
  }

  try {
    await routeForTenant(
      routerEnv,
      { orgId: input.actor.orgId, tier: input.actor.tier ?? "shared" },
      async (db) => {
        await db.query(
          `
          INSERT INTO public.audit_logs (
            audit_id, org_id, actor_id, actor_type, role,
            tool_name, request_id, outcome, reason_code, duration_ms
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          `,
          [
            emitted.auditId,
            emitted.orgId,
            emitted.actorId,
            emitted.actorType,
            emitted.role,
            emitted.tool,
            emitted.requestId,
            emitted.outcome,
            emitted.reasonCode,
            emitted.durationMs,
          ],
        );
      },
    );
  } catch {
    // Best-effort DB write; structured log is already recorded.
  }

  return emitted.auditId;
}

export async function listAuditLogsForTenant(
  routerEnv: TenantRouterEnv,
  tenant: { orgId: string; tier: IsolationTier },
  limit = 25,
): Promise<AuditLogEntry[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  return routeForTenant(routerEnv, tenant, async (db) => {
    const res = await db.query<{
      audit_id: string;
      org_id: string;
      actor_id: string;
      actor_type: AuditActorType;
      role: string;
      tool_name: string;
      request_id: string;
      outcome: AuditOutcome;
      reason_code: string;
      duration_ms: number;
      created_at: string | Date;
    }>(
      `
      SELECT audit_id, org_id, actor_id, actor_type, role,
             tool_name, request_id, outcome, reason_code, duration_ms,
             created_at::TEXT AS created_at
      FROM public.audit_logs
      WHERE org_id = $1
      ORDER BY created_at DESC, audit_id DESC
      LIMIT $2
      `,
      [tenant.orgId, safeLimit],
    );

    return res.rows.map((row) => ({
      auditId: row.audit_id,
      orgId: row.org_id,
      actorId: row.actor_id,
      actorType: row.actor_type,
      role: row.role,
      toolName: row.tool_name,
      requestId: row.request_id,
      outcome: row.outcome,
      reasonCode: row.reason_code,
      durationMs: Number(row.duration_ms),
      createdAt: String(row.created_at),
    }));
  });
}
