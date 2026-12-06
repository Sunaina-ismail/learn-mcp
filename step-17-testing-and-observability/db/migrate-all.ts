import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "@neondatabase/serverless";

function loadLocalEnv(): void {
  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  try {
    process.loadEnvFile(devVarsPath);
  } catch {
    // Allow running with environment variables supplied directly.
  }
}

async function migrateSingleDatabase(
  label: string,
  connectionString: string,
  migrationsDir: string,
  files: string[],
): Promise<void> {
  const pool = new Pool({ connectionString });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await pool.query<{ filename: string }>(
      "SELECT filename FROM public.schema_migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[${label}] Skipping already applied: ${file}`);
        continue;
      }

      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file],
        );
        await client.query("COMMIT");
        console.log(`[${label}] Applied: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
}

async function runAllMigrations(): Promise<void> {
  loadLocalEnv();

  const targets: Array<{ label: string; url: string }> = [];
  if (process.env.DATABASE_URL?.trim()) {
    targets.push({ label: "shared", url: process.env.DATABASE_URL.trim() });
  }
  if (process.env.ENTERPRISE_DATABASE_URL?.trim()) {
    targets.push({
      label: "enterprise",
      url: process.env.ENTERPRISE_DATABASE_URL.trim(),
    });
  }

  const extraUrls = (process.env.TENANT_DATABASE_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  extraUrls.forEach((url, index) => {
    targets.push({ label: `extra-${index + 1}`, url });
  });

  if (targets.length === 0) {
    throw new Error(
      "No database URLs found. Set DATABASE_URL (and optionally ENTERPRISE_DATABASE_URL / TENANT_DATABASE_URLS).",
    );
  }

  const migrationsDir = path.resolve(import.meta.dirname, "migrations");
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  for (const target of targets) {
    await migrateSingleDatabase(target.label, target.url, migrationsDir, files);
  }
}

runAllMigrations().catch((error) => {
  console.error("Multi-database migration failed:", error);
  process.exitCode = 1;
});
