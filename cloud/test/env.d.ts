import type { Env as WorkerEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** JSON: every file in `migrations/`, sorted, with the SHA-256 of its bytes. */
      MIGRATION_DIGESTS: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "OwnerStore";
    }
  }
}
