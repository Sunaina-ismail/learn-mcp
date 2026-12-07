import { resolveMembershipForUser } from "./auth";
import { forTenant } from "./db";

export type IsolationTier = "shared" | "enterprise";

export interface TenantContext {
  readonly orgId: string;
  readonly orgName: string;
  readonly userId: string;
  readonly role: string;
  readonly email: string;
  readonly tier: IsolationTier;
  readonly dbBinding: string;
  readonly requestId: string;
}

export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function sanitizeSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid tenant-scoped key segment: "${raw}".`);
  }
  return trimmed;
}

/**
 * Builds a Workers KV key strictly prefixed with the verified tenant orgId:
 * `org:<orgId>:<part1>:<part2>...`.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key part.");
  }
  const orgId = sanitizeSegment(ctx.orgId);
  const safeParts = parts.map(sanitizeSegment);
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a Durable Object instance name strictly prefixed with the tenant orgId:
 * `org:<orgId>:<part1>:<part2>...` (e.g. `org:<orgId>:user:<userId>`).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = sanitizeSegment(ctx.orgId);
  const safeParts = (parts.length > 0 ? parts : ["default"]).map(sanitizeSegment);
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Creates a tenant envelope for Queues, Cloudflare Workflows, MCP Tasks, and Events
 * (Steps 12-15). Handlers re-verify membership in D1 before touching tenant data.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}

/**
 * Extracts verified TenantContext from the MCP request context attached by `/mcp` auth.
 */
export function requireTenantContext(ctx: {
  http?: { authInfo?: { extra?: Record<string, unknown> } };
}): TenantContext {
  const extra = ctx.http?.authInfo?.extra as Partial<TenantContext> | undefined;
  if (!extra?.userId || !extra?.orgId || !extra?.role || !extra?.tier || !extra?.requestId) {
    throw new Error("Missing verified TenantContext on MCP request.");
  }

  return Object.freeze({
    orgId: extra.orgId,
    orgName: extra.orgName ?? "Company",
    userId: extra.userId,
    role: extra.role,
    email: extra.email ?? "",
    tier: extra.tier,
    dbBinding: extra.dbBinding ?? "HYPERDRIVE",
    requestId: extra.requestId,
  });
}

/**
 * Resolves the verified tenant context once per HTTP request by:
 * 1) Reading `sub` and optional `orgId` from the verified JWT token,
 * 2) Re-checking live membership & role in D1 (removed/demoted users lose access immediately),
 * 3) Looking up isolation tier (`shared` vs `enterprise`) in Postgres under RLS.
 */
export async function resolveTenantContext(params: {
  d1: D1Database;
  sharedConnectionString: string | null;
  userId: string;
  tokenOrgId?: string;
}): Promise<TenantContext | null> {
  const membership = await resolveMembershipForUser(
    params.d1,
    params.userId,
    params.tokenOrgId,
  );
  if (!membership || (params.tokenOrgId && membership.orgId !== params.tokenOrgId)) {
    return null;
  }

  let tier: IsolationTier = "shared";
  let dbBinding = "HYPERDRIVE";

  if (params.sharedConnectionString) {
    try {
      const row = await forTenant(
        params.sharedConnectionString,
        membership.orgId,
        async (db) => {
          const res = await db.query<{ tier: string; db_binding: string }>(
            `SELECT tier, db_binding FROM public.tenants WHERE org_id = $1 LIMIT 1`,
            [membership.orgId],
          );
          return res.rows[0] ?? null;
        },
      );
      if (row && row.tier === "enterprise") {
        tier = "enterprise";
        dbBinding = row.db_binding || "HYPERDRIVE_ENTERPRISE";
      }
    } catch {
      // Fallback safely to shared tier if tenants table is not yet initialized in minimal dev setups.
    }
  }

  return Object.freeze({
    orgId: membership.orgId,
    orgName: membership.orgName,
    userId: params.userId,
    role: membership.role,
    email: membership.email,
    tier,
    dbBinding,
    requestId: crypto.randomUUID(),
  });
}
