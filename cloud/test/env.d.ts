/// <reference types="vite/client" />
import type { Env as WorkerEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** JSON: every file in `migrations/`, sorted, with the SHA-256 of its bytes. */
      MIGRATION_DIGESTS: string;
      /** JSON: `testing/fixtures/org-insights/validator-cases.json`, read by both test suites. */
      INSIGHT_VALIDATOR_CASES: string;
      INSIGHT_EVAL_CONTEXTS: string;
      /** JSON: `testing/fixtures/org-playbooks/validator-cases.json`, read by both test suites. */
      PLAYBOOK_VALIDATOR_CASES: string;
      /** JSON: `testing/fixtures/org-playbooks/eval-contexts.json`. */
      PLAYBOOK_EVAL_CONTEXTS: string;
      HIBERNATION_SOURCES: string;
      /** SPKI PEM of the per-run APNs key, to verify provider tokens. */
      TEST_APNS_PUBLIC_KEY: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "OwnerStore" | "CompanionHub" | "OrgTelemetry" | "PageRoom" | "OwnerCatalog";
    }
  }
}
