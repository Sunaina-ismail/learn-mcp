import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://stockroom_app:test@localhost:5432/neondb";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          APP_DATABASE_URL:
            "postgresql://stockroom_app:test@localhost:5432/neondb",
        },
      },
    }),
  ],
});
