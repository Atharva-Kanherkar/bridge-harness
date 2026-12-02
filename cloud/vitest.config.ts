import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrationsDir = path.join(import.meta.dirname, "migrations");

/** Each migration file's name and the SHA-256 of its bytes, for the schema pin. */
const migrationDigests = readdirSync(migrationsDir)
  .toSorted()
  .map((name) => ({
    name,
    sha256: createHash("sha256").update(readFileSync(path.join(migrationsDir, name))).digest("hex"),
  }));

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tokens from these client ids are accepted; anything else is refused.
          WORKOS_CLIENT_IDS: "client_test_primary, client_test_secondary",
          TEST_MIGRATIONS: await readD1Migrations(migrationsDir),
          MIGRATION_DIGESTS: JSON.stringify(migrationDigests),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
