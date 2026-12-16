import { forTenant, resolveWorkerConnectionString, type SqlExecutor } from "./db";
import { withSpan } from "./telemetry";
import type { TenantContext } from "./tenant";

export { resolveWorkerConnectionString };

export interface TenantRouterEnv {
  HYPERDRIVE?: { connectionString: string };
  APP_DATABASE_URL?: string;
  DATABASE_URL?: string;
  testTenantRunner?: <T>(orgId: string, fn: (db: SqlExecutor) => Promise<T>) => Promise<T>;
}

export async function routeForTenant<T>(
  workerEnv: TenantRouterEnv,
  tenant: Pick<TenantContext, "orgId">,
  fn: (db: SqlExecutor) => Promise<T>,
): Promise<T> {
  if (workerEnv.testTenantRunner) {
    return withSpan(
      "db.forTenant",
      { orgId: tenant.orgId },
      () => workerEnv.testTenantRunner!(tenant.orgId, fn),
    );
  }

  const connStr = resolveWorkerConnectionString(workerEnv);
  if (!connStr) {
    throw new Error("Database configuration missing: HYPERDRIVE binding or APP_DATABASE_URL is required.");
  }

  return withSpan(
    "db.forTenant",
    { orgId: tenant.orgId },
    () => forTenant(connStr, tenant.orgId, fn),
  );
}
