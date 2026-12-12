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
        },
        // A stand-in for the built viewer, so tests never need a build.
        assets: { directory: path.join(root, "test/fixtures/viewer"), hasUserWorker: true, runWorkerFirst: ["/a", "/a/*", "/p", "/p/*", "/auth", "/auth/*", "/invite/*", "/api", "/api/*", "/health"] },
        // Tests drive the queue with their own purger; no self binding.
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
