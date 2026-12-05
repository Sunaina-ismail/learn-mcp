import { forTenant, type SqlExecutor } from "./db";
import type { TenantContext } from "./tenant";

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
  return forTenant(connStr, tenant.orgId, fn);
}
