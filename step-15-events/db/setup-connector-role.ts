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

function escapeLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function setupConnectorRole(): Promise<void> {
  loadLocalEnv();
  const ownerUrl = process.env.DATABASE_URL?.trim();
  const appUrl = (process.argv[2] ?? process.env.APP_DATABASE_URL ?? "").trim();

  if (!ownerUrl || !appUrl) {
    throw new Error(
      "Both DATABASE_URL (owner) and APP_DATABASE_URL (connector role URL) must be set in .dev.vars or passed via CLI/env.",
    );
  }

  const parsed = new URL(appUrl);
  const roleName = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (roleName !== "stockroom_app" || !password) {
    throw new Error(
      "APP_DATABASE_URL must use username 'stockroom_app' and include a non-empty password.",
    );
  }

  const pool = new Pool({ connectionString: ownerUrl });
  try {
    await pool.query(
      `ALTER ROLE stockroom_app WITH LOGIN PASSWORD ${escapeLiteral(password)} NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
    );
    console.log("Configured login & password for least-privilege role 'stockroom_app'.");
  } finally {
    await pool.end();
  }
}

setupConnectorRole().catch((error) => {
  console.error("Failed to configure connector role:", error);
  process.exitCode = 1;
});
