/// <reference types="vite/client" />
import type { Env as WorkerEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      MIGRATION_DIGESTS: string;
      INSIGHT_VALIDATOR_CASES: string;
      INSIGHT_EVAL_CONTEXTS: string;
      PLAYBOOK_VALIDATOR_CASES: string;
      PLAYBOOK_EVAL_CONTEXTS: string;
      TEST_APNS_PUBLIC_KEY: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "OwnerStore" | "CompanionHub" | "OrgTelemetry" | "PageRoom" | "OwnerCatalog";
    }
  }
}
