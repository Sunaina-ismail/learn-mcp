import { resolveMembershipForUser } from "./auth";

export type IsolationTier = "shared";

export interface TenantContext {
  readonly orgId: string;
  readonly orgName: string;
  readonly userId: string;
  readonly role: string;
  readonly email: string;
  readonly tier: IsolationTier;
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
 * Builds a tenant-scoped identifier strictly prefixed with verified orgId:
 * `org:<orgId>:<part1>:<part2>...`.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = sanitizeSegment(ctx.orgId);
  const safeParts = (parts.length > 0 ? parts : ["default"]).map(sanitizeSegment);
  return `org:${orgId}:${safeParts.join(":")}`;
}

export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}

export function requireTenantContext(ctx: {
  http?: { authInfo?: { extra?: Record<string, unknown> } };
}): TenantContext {
  const extra = ctx.http?.authInfo?.extra as Partial<TenantContext> | undefined;
  if (!extra?.userId || !extra?.orgId || !extra?.role || !extra?.requestId) {
    throw new Error("Missing verified TenantContext on MCP request.");
  }

  return Object.freeze({
    orgId: extra.orgId,
    orgName: extra.orgName ?? "Company",
    userId: extra.userId,
    role: extra.role,
    email: extra.email ?? "",
    tier: "shared",
    requestId: extra.requestId,
  });
}

/**
 * Re-reads live membership & role in D1 on every request so removed or
 * demoted users lose access immediately without waiting for JWT expiry.
 */
export async function resolveTenantContext(params: {
  d1: D1Database;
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

  return Object.freeze({
    orgId: membership.orgId,
    orgName: membership.orgName,
    userId: params.userId,
    role: membership.role,
    email: membership.email,
    tier: "shared",
    requestId: `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
  });
}
