import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrationsDir = path.join(import.meta.dirname, "migrations");

const insightCases = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-insights/validator-cases.json"), "utf8");
const insightEvalContexts = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-insights/eval-contexts.json"), "utf8");
const playbookCases = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-playbooks/validator-cases.json"), "utf8");
const playbookEvalContexts = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-playbooks/eval-contexts.json"), "utf8");

const migrationDigests = readdirSync(migrationsDir)
  .toSorted()
  .map((name) => ({
    name,
    sha256: createHash("sha256").update(readFileSync(path.join(migrationsDir, name))).digest("hex"),
  }));

const apnsKey = generateKeyPairSync("ec", { namedCurve: "P-256" });

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          WORKOS_CLIENT_IDS: "client_test_primary, client_test_secondary",
          WORKOS_API_KEY: "sk_test_bridge_cloud_secret",
          WORKOS_WEBHOOK_SECRET: "whsec_test_bridge_cloud",
          TEST_MIGRATIONS: await readD1Migrations(migrationsDir),
          MIGRATION_DIGESTS: JSON.stringify(migrationDigests),
          INSIGHT_VALIDATOR_CASES: insightCases,
          INSIGHT_EVAL_CONTEXTS: insightEvalContexts,
          PLAYBOOK_VALIDATOR_CASES: playbookCases,
          PLAYBOOK_EVAL_CONTEXTS: playbookEvalContexts,
          APNS_TEAM_ID: "TEAMID1234",
          APNS_KEY_ID: "KEYID12345",
          APNS_TOPIC: "dev.bridge.companion",
          APNS_PRIVATE_KEY: apnsKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          TEST_APNS_PUBLIC_KEY: apnsKey.publicKey.export({ type: "spki", format: "pem" }).toString(),
          ADMIN_ORIGIN: "https://admin.test",
          API_ORIGIN: "https://cloud.test",
          TELEMETRY_RETENTION: "on",
          TELEMETRY_CONTENT_KEY: randomBytes(32).toString("base64"),
          R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
          R2_ACCESS_KEY_ID: "test-access-key-id",
          R2_SECRET_ACCESS_KEY: "test-secret-access-key",
          PAGES_BUCKET_NAME: "bridge-pages-dev",
          PAGES_ORIGIN: "https://pages.test",
          ARTIFACT_TOKEN_KEY: randomBytes(32).toString("base64"),
          PAGE_TOKEN_KEY: randomBytes(32).toString("base64"),
        },
        assets: {
          directory: path.join(import.meta.dirname, "test/fixtures/console"),
          hasUserWorker: true,
          runWorkerFirst: true,
          notFoundHandling: "single-page-application",
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 20_000,
  },
});
