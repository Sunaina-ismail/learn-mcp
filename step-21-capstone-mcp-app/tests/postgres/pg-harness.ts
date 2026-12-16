import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { Client, Pool } from "pg";
import type { SqlExecutor } from "../../src/db";
import type { TenantRouterEnv } from "../../src/router";

export interface RealPostgresHarness {
  backend: "pg" | "pglite";
  routerEnv: TenantRouterEnv;
  queryAsOwner<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
  withOwnerTenant<T>(orgId: string, fn: (db: SqlExecutor) => Promise<T>): Promise<T>;
  withAppNoTenant<T>(fn: (db: SqlExecutor) => Promise<T>): Promise<T>;
  cleanupOrgs(orgIds: string[]): Promise<void>;
  close(): Promise<void>;
}

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "..", "db", "migrations");

async function readMigrations(): Promise<{ m1: string; m2: string }> {
  const [m1, m2] = await Promise.all([
    readFile(path.join(MIGRATIONS_DIR, "0001_stockroom_inventory_3nf.sql"), "utf8"),
    readFile(path.join(MIGRATIONS_DIR, "0002_rls_and_least_privilege.sql"), "utf8"),
  ]);
  return { m1, m2 };
}

function escapeLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export async function createRealPostgresHarness(): Promise<RealPostgresHarness> {
  const ownerUrl = process.env.DATABASE_URL?.trim();
  const appUrl = process.env.APP_DATABASE_URL?.trim();
  const { m1, m2 } = await readMigrations();

  if (ownerUrl && appUrl) {
    const ownerPool = new Pool({ connectionString: ownerUrl });
    const parsedApp = new URL(appUrl);
    const appUser = decodeURIComponent(parsedApp.username);
    const appPw = decodeURIComponent(parsedApp.password);
    if (appUser !== "stockroom_app" || !appPw) {
      await ownerPool.end();
      throw new Error("APP_DATABASE_URL must connect as 'stockroom_app' with a password.");
    }

    await ownerPool.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await ownerPool.query<{ filename: string }>(
      "SELECT filename FROM public.schema_migrations",
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    if (!applied.has("0001_stockroom_inventory_3nf.sql")) {
      const client = await ownerPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(m1);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING",
          ["0001_stockroom_inventory_3nf.sql"],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    await ownerPool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
          EXECUTE 'CREATE ROLE stockroom_app WITH LOGIN PASSWORD ' || ${escapeLiteral(escapeLiteral(appPw))} || ' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION';
        END IF;
      END
      $$;
    `);

    if (!applied.has("0002_rls_and_least_privilege.sql")) {
      const client = await ownerPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(m2);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING",
          ["0002_rls_and_least_privilege.sql"],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    return {
      backend: "pg",
      routerEnv: { APP_DATABASE_URL: appUrl },
      async queryAsOwner<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ) {
        const res = await ownerPool.query<R>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
      async withOwnerTenant<T>(orgId: string, fn: (db: SqlExecutor) => Promise<T>): Promise<T> {
        const client = await ownerPool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
          const out = await fn(client);
          await client.query("COMMIT");
          return out;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async withAppNoTenant<T>(fn: (db: SqlExecutor) => Promise<T>): Promise<T> {
        const client = new Client({ connectionString: appUrl });
        await client.connect();
        try {
          return await fn(client);
        } finally {
          await client.end().catch(() => {});
        }
      },
      async cleanupOrgs(orgIds: string[]) {
        if (orgIds.length === 0) return;
        const tables = [
          "policy_passages",
          "policy_documents",
          "inventory_import_errors",
          "inventory_imports",
          "purchase_order_lines",
          "purchase_orders",
          "stock_movements",
          "products",
          "suppliers",
          "company_settings",
          "audit_logs",
          "tenants",
        ];
        for (const orgId of orgIds) {
          const client = await ownerPool.connect();
          try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
            for (const tbl of tables) {
              await client.query(`DELETE FROM public.${tbl} WHERE org_id = $1`, [orgId]);
            }
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
          } finally {
            client.release();
          }
        }
      },
      async close() {
        await ownerPool.end();
      },
    };
  }

  // Fallback when DATABASE_URL/APP_DATABASE_URL are not set: real Postgres via PGlite + vector + Forced RLS
  const pg = new PGlite({ extensions: { vector } });
  await pg.exec(m1);
  await pg.exec(
    "CREATE ROLE stockroom_app WITH LOGIN PASSWORD 'pglite_ci' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;",
  );
  await pg.exec(m2);

  let lock = Promise.resolve();
  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = lock.then(work, work);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const makeExecutor = (): SqlExecutor => ({
    async query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ) {
      const res = await pg.query<R>(sql, params);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });

  const routerEnv: TenantRouterEnv = {
    testTenantRunner: <T>(orgId: string, fn: (db: SqlExecutor) => Promise<T>) =>
      runSerialized(async () => {
        if (!orgId.trim()) {
          throw new Error("Missing tenant orgId for database transaction.");
        }
        const db = makeExecutor();
        await pg.query("BEGIN");
        await pg.query("SET LOCAL ROLE stockroom_app");
        await pg.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        try {
          const out = await fn(db);
          await pg.query("COMMIT");
          return out;
        } catch (err) {
          await pg.query("ROLLBACK").catch(() => {});
          throw err;
        }
      }),
  };

  return {
    backend: "pglite",
    routerEnv,
    async queryAsOwner<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ) {
      return runSerialized(async () => {
        const res = await pg.query<R>(sql, params);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      });
    },
    async withOwnerTenant<T>(orgId: string, fn: (db: SqlExecutor) => Promise<T>): Promise<T> {
      return runSerialized(async () => {
        const db = makeExecutor();
        await pg.query("BEGIN");
        await pg.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        try {
          const out = await fn(db);
          await pg.query("COMMIT");
          return out;
        } catch (err) {
          await pg.query("ROLLBACK").catch(() => {});
          throw err;
        }
      });
    },
    async withAppNoTenant<T>(fn: (db: SqlExecutor) => Promise<T>): Promise<T> {
      return runSerialized(async () => {
        const db = makeExecutor();
        await pg.query("BEGIN");
        await pg.query("SET LOCAL ROLE stockroom_app");
        try {
          const out = await fn(db);
          await pg.query("COMMIT");
          return out;
        } catch (err) {
          await pg.query("ROLLBACK").catch(() => {});
          throw err;
        }
      });
    },
    async cleanupOrgs(orgIds: string[]) {
      if (orgIds.length === 0) return;
      await runSerialized(async () => {
        const tables = [
          "policy_passages",
          "policy_documents",
          "inventory_import_errors",
          "inventory_imports",
          "purchase_order_lines",
          "purchase_orders",
          "stock_movements",
          "products",
          "suppliers",
          "company_settings",
          "audit_logs",
          "tenants",
        ];
        for (const tbl of tables) {
          await pg.query(`DELETE FROM public.${tbl} WHERE org_id = ANY($1::text[])`, [orgIds]);
        }
      });
    },
    async close() {
      await pg.close();
    },
  };
}
