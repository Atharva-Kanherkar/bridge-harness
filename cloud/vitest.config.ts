import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrationsDir = path.join(import.meta.dirname, "migrations");

/** The org insight check's cases, shared with bridge-core so the Mac and the cloud agree (#1437). */
const insightCases = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-insights/validator-cases.json"), "utf8");
/** The org insights eval's contexts, whose digests must match `renderDigest`. */
const insightEvalContexts = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-insights/eval-contexts.json"), "utf8");
/** The playbook proposal check's cases, shared with bridge-core (#1440). */
const playbookCases = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-playbooks/validator-cases.json"), "utf8");
/** The playbook eval's contexts, whose digests must match `renderPlaybookDigest`. */
const playbookEvalContexts = readFileSync(path.join(import.meta.dirname, "../testing/fixtures/org-playbooks/eval-contexts.json"), "utf8");

/** The Durable Object sources the hibernation guard scans (A12). */
const hibernationSources = JSON.stringify(
  Object.fromEntries(
    ["src/page-room.ts", "src/owner-catalog.ts", "src/live-frames.ts", "src/room-comments.ts", "src/room-storage.ts", "pages/src/purge-queue.ts"].map((file) => [
      file,
      readFileSync(path.join(import.meta.dirname, file), "utf8"),
    ]),
  ),
);

/** Each migration file's name and the SHA-256 of its bytes, for the schema pin. */
const migrationDigests = readdirSync(migrationsDir)
  .toSorted()
  .map((name) => ({
    name,
    sha256: createHash("sha256").update(readFileSync(path.join(migrationsDir, name))).digest("hex"),
  }));

/** An APNs signing key made per run, so tests can check the provider token's signature. */
const apnsKey = generateKeyPairSync("ec", { namedCurve: "P-256" });

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tokens from these client ids are accepted; anything else is refused.
          WORKOS_CLIENT_IDS: "client_test_primary, client_test_secondary",
          WORKOS_API_KEY: "sk_test_bridge_cloud_secret",
          WORKOS_WEBHOOK_SECRET: "whsec_test_bridge_cloud",
          TEST_MIGRATIONS: await readD1Migrations(migrationsDir),
          MIGRATION_DIGESTS: JSON.stringify(migrationDigests),
          INSIGHT_VALIDATOR_CASES: insightCases,
          INSIGHT_EVAL_CONTEXTS: insightEvalContexts,
          PLAYBOOK_VALIDATOR_CASES: playbookCases,
          PLAYBOOK_EVAL_CONTEXTS: playbookEvalContexts,
          HIBERNATION_SOURCES: hibernationSources,
          APNS_TEAM_ID: "TEAMID1234",
          APNS_KEY_ID: "KEYID12345",
          APNS_TOPIC: "dev.bridge.companion",
          APNS_PRIVATE_KEY: apnsKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          TEST_APNS_PUBLIC_KEY: apnsKey.publicKey.export({ type: "spki", format: "pem" }).toString(),
          ADMIN_ORIGIN: "https://admin.test",
          API_ORIGIN: "https://cloud.test",
          // Retention deletes in tests; one test turns it off on its store.
          TELEMETRY_RETENTION: "on",
          // Wraps each organization's telemetry data key; made per run.
          TELEMETRY_CONTENT_KEY: randomBytes(32).toString("base64"),
          // Presigned image uploads (assets-presign.ts): a stand-in R2 S3 token.
          R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
          R2_ACCESS_KEY_ID: "test-access-key-id",
          R2_SECRET_ACCESS_KEY: "test-secret-access-key",
          PAGES_BUCKET_NAME: "bridge-pages-dev",
          PAGES_ORIGIN: "https://pages.test",
          // Seals public and invite tokens (artifact-tokens.ts); made per run.
          ARTIFACT_TOKEN_KEY: randomBytes(32).toString("base64"),
          PAGE_TOKEN_KEY: randomBytes(32).toString("base64"),
        },
        // A stand-in for the built console, so the tests never need a build.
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
    // The console's own tests (`admin/src`) run in jsdom from the repository root.
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // Each test runs whole flows through workerd, D1 and Durable Objects. On a
    // busy CI runner a few of them passed 5 s while finishing in milliseconds
    // locally, so the default timeout turned load into failures.
    testTimeout: 20_000,
  },
});
