import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://stockroom_app:test@shared-neon.local:5432/neondb";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            wrangler: {
              configPath: "./wrangler.jsonc",
            },
            miniflare: {
              bindings: {
                BETTER_AUTH_SECRET:
                  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                CONFIRMATION_SECRET:
                  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
                EMBED_MODE: "test",
                APP_DATABASE_URL:
                  "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: [
            "test/**/*.test.ts",
            "tests/security/**/*.test.ts",
            "tests/tenancy/**/*.test.ts",
            "tests/unit/**/*.test.ts",
          ],
        },
      },
      {
        test: {
          name: "postgres",
          environment: "node",
          include: ["tests/postgres/**/*.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
