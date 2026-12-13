import { Client } from "pg";

export interface SqlExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

/**
 * Resolves the Postgres connection string for the Worker runtime.
 * Prefers Cloudflare Hyperdrive in production/staging and falls back to
 * least-privilege APP_DATABASE_URL (or DATABASE_URL) in local dev/tests.
 */
export function resolveWorkerConnectionString(workerEnv: {
  HYPERDRIVE?: { connectionString: string };
  APP_DATABASE_URL?: string;
  DATABASE_URL?: string;
}): string | null {
  const hyperdriveUrl = workerEnv.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) {
    return hyperdriveUrl;
  }

  const appUrl = workerEnv.APP_DATABASE_URL?.trim();
  if (appUrl) {
    return appUrl;
  }

  const fallbackUrl = workerEnv.DATABASE_URL?.trim();
  return fallbackUrl ? fallbackUrl : null;
}

/**
 * Opens a short-lived Postgres connection through Hyperdrive (or local URL),
 * begins a transaction, binds `app.tenant_id` for THIS transaction only via
 * `set_config('app.tenant_id', $1, true)`, runs the callback, and commits/rolls back.
 */
export async function forTenant<T>(
  connectionString: string,
  orgId: string,
  fn: (db: SqlExecutor) => Promise<T>,
): Promise<T> {
  if (!orgId.trim()) {
    throw new Error("Missing tenant orgId for database transaction.");
  }

  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors if connection dropped.
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
