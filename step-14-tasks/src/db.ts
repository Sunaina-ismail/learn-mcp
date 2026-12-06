import { Client } from "pg";

export interface SqlExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

/**
 * Resolves the Postgres connection string for the Worker runtime.
 * Prefers Cloudflare Hyperdrive in production/preview and falls back to the
 * least-privilege APP_DATABASE_URL (or local DATABASE_URL) in dev/tests.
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
 * begins a transaction, binds `app.tenant_id` for this transaction ONLY via
 * `set_config('app.tenant_id', $1, true)` so pooled connections never leak
 * tenant context across requests (book lesson 19.9), commits, and closes cleanly.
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
  // Prevent unhandled EventEmitter 'error' crashes if Neon closes an idle socket.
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
      // Ignore rollback errors if connection was dropped.
    }
    throw error;
  } finally {
    await client.end().catch(() => {
      // Ignore socket shutdown noise after response completion.
    });
  }
}
