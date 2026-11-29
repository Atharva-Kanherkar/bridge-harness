import type { OwnerStore } from "./owner-store";

export interface Env {
  DB: D1Database;
  OWNER_STORE: DurableObjectNamespace<OwnerStore>;
  /** Comma-separated WorkOS client ids whose tokens this Worker accepts. */
  WORKOS_CLIENT_IDS: string;
}
