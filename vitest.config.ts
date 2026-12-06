import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

// Everything runs inside workerd against a migrated local D1: the core modules
// (which proves they stay platform-free) and the Worker's HTTP API.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        singleWorker: true,
        isolatedStorage: false,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-for-integration-tests-only",
            CREDENTIALS_KEY: "dGVzdC1jcmVkZW50aWFscy1rZXktMzItYnl0ZXMhISE=",
            APP_URL: "http://localhost:8795",
            SMTP2GO_WEBHOOK_SECRET: "test-webhook-secret",
            SETUP_CODE: "test-setup-code",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 20_000,
      // The IMAP library is CommonJS with Node built-ins; pre-bundle it so tests can load the Workers mail transport.
      deps: { optimizer: { ssr: { enabled: true, include: ["imapflow"], rolldownOptions: { external: [/^node:/, ...builtinModules] } } } },
    },
  };
});
