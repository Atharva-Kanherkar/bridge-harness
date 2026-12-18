import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = import.meta.dirname;

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: path.join(root, "wrangler.jsonc") },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(root, "../migrations")),
          PAGES_ORIGIN: "https://pages.test",
          WORKOS_CLIENT_ID: "client_pages_test",
          WORKOS_API_KEY: "sk_test_not_a_real_key",
          VIEWER_TICKET_KEY: "test-viewer-key-0123456789abcdef0123456789",
        },
        assets: { directory: path.join(root, "test/fixtures/viewer"), hasUserWorker: true, runWorkerFirst: ["/a", "/a/*", "/p", "/p/*", "/auth", "/auth/*", "/i/*", "/api", "/api/*", "/health"] },
        serviceBindings: {},
      },
    })),
  ],
  test: {
    root,
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 20_000,
  },
});
