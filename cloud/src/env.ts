import type { CompanionHub } from "./companion-hub";
import type { OwnerStore } from "./owner-store";

export interface Env {
  DB: D1Database;
  OWNER_STORE: DurableObjectNamespace<OwnerStore>;
  /** Comma-separated WorkOS client ids whose tokens this Worker accepts. */
  WORKOS_CLIENT_IDS: string;
  /** One per person: their paired phones. */
  COMPANION_HUB: DurableObjectNamespace<CompanionHub>;
  /**
   * APNs token auth. With any of these missing, pairing and events answer 503
   * `push_unavailable` and the rest of the API is unaffected. The key is a
   * secret (`wrangler secret put APNS_PRIVATE_KEY`); the rest are vars.
   */
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  /** The iPhone app's bundle id. */
  APNS_TOPIC?: string;
  /**
   * Server-only WorkOS API key (`wrangler secret put WORKOS_API_KEY`), used
   * for organization creation, invitations and membership checks. Never sent
   * to a client or logged. Unset, WorkOS-backed org routes answer 503
   * `workos_unavailable` and the rest of the API is unaffected.
   */
  WORKOS_API_KEY?: string;
  /**
   * The signing secret of the WorkOS webhook endpoint that points at
   * `/v1/webhooks/workos` (`wrangler secret put WORKOS_WEBHOOK_SECRET`).
   * Unset, that route answers 503 `webhooks_unavailable` and reads nothing.
   */
  WORKOS_WEBHOOK_SECRET?: string;
}
