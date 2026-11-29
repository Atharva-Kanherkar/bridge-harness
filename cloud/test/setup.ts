import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Storage is isolated per test file; migrations run once per file.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
