import { forTenant, lookupOrgByStripeKey, type SqlExecutor } from "./db";
import { withSpan } from "./telemetry";
import type { IsolationTier, TenantContext } from "./tenant";

export interface TenantRouterEnv {
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  APP_DATABASE_URL?: string;
  ENTERPRISE_APP_DATABASE_URL?: string;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

export function resolveSharedConnectionString(
  workerEnv: TenantRouterEnv,
): string | null {
  return (
    workerEnv.HYPERDRIVE?.connectionString?.trim() ||
    workerEnv.APP_DATABASE_URL?.trim() ||
    workerEnv.DATABASE_URL?.trim() ||
    null
  );
}

export function resolveEnterpriseConnectionString(
  workerEnv: TenantRouterEnv,
): string | null {
  return (
    workerEnv.HYPERDRIVE_ENTERPRISE?.connectionString?.trim() ||
    workerEnv.ENTERPRISE_APP_DATABASE_URL?.trim() ||
    workerEnv.ENTERPRISE_DATABASE_URL?.trim() ||
    null
  );
}

/**
 * Resolves the Postgres connection string for a TenantContext without exposing
 * isolation tier or Hyperdrive configuration to individual MCP tools.
 */
export function connectionStringForTenant(
  workerEnv: TenantRouterEnv,
  tenant: Pick<TenantContext, "tier">,
): string | null {
  if (tenant.tier === "enterprise") {
    return resolveEnterpriseConnectionString(workerEnv);
  }
  return resolveSharedConnectionString(workerEnv);
}

/**
 * Single router entrypoint used by all tools, resources, and prompts.
 * Routes shared-tier tenants to the shared Hyperdrive pool and enterprise-tier
 * tenants to their dedicated Hyperdrive pool, wrapping every call in `forTenant`.
 */
export async function routeForTenant<T>(
  workerEnv: TenantRouterEnv,
  tenant: Pick<TenantContext, "orgId" | "tier">,
  fn: (db: SqlExecutor) => Promise<T>,
): Promise<T> {
  const connStr = connectionStringForTenant(workerEnv, tenant);
  if (!connStr) {
    throw new Error(
      `Database configuration missing for tenant tier "${tenant.tier}".`,
    );
  }
  return withSpan(
    "db.forTenant",
    {
      orgId: tenant.orgId,
      attributes: { tier: tenant.tier },
    },
    () => forTenant(connStr, tenant.orgId, fn),
  );
}

/**
 * Resolves a tenant's isolation tier from Postgres for background jobs
 * (Queues and Workflows) that hold a verified orgId envelope instead of an
 * HTTP session.
 */
export async function resolveOrgTierFromDb(
  workerEnv: TenantRouterEnv,
  orgId: string,
): Promise<IsolationTier> {
  const sharedConn = resolveSharedConnectionString(workerEnv);
  if (!sharedConn) {
    return "shared";
  }

  try {
    return await forTenant(sharedConn, orgId, async (db) => {
      const res = await db.query<{ tier: string }>(
        `SELECT tier FROM public.tenants WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      return res.rows[0]?.tier === "enterprise" ? "enterprise" : "shared";
    });
  } catch {
    return "shared";
  }
}

export async function lookupOrgForStripeWebhook(
  workerEnv: TenantRouterEnv,
  lookupKey: string,
): Promise<string | null> {
  const sharedConn = resolveSharedConnectionString(workerEnv);
  if (!sharedConn) {
    throw new Error("Database configuration missing for Stripe webhook lookup.");
  }
  return lookupOrgByStripeKey(sharedConn, lookupKey);
}

export async function runInSharedTenantDb<T>(
  workerEnv: TenantRouterEnv,
  orgId: string,
  fn: (db: SqlExecutor) => Promise<T>,
): Promise<T> {
  const sharedConn = resolveSharedConnectionString(workerEnv);
  if (!sharedConn) {
    throw new Error("Database configuration missing for shared tenant write.");
  }
  return withSpan("db.forTenant", { orgId, attributes: { tier: "shared" } }, () =>
    forTenant(sharedConn, orgId, fn),
  );
}
