import type { PagesEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends PagesEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "PurgeQueue";
    }
  }
}
