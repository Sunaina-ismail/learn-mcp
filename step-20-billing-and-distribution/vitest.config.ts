import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://stockroom_app:test@shared-neon.local:5432/neondb";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://stockroom_app:test@enterprise-neon.local:5432/stockroom_enterprise";

export default defineConfig({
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
          ENTERPRISE_APP_DATABASE_URL:
            "postgresql://stockroom_app:test@enterprise-neon.local:5432/stockroom_enterprise",
          STRIPE_WEBHOOK_SECRET: "whsec_test_local_secret_1234567890",
        },
      },
    }),
  ],
});
