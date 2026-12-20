import type { CompanionHub } from "./companion-hub";
import type { OrgTelemetry } from "./org-telemetry";
import type { OwnerCatalog } from "./owner-catalog";
import type { OwnerStore } from "./owner-store";
import type { PageRoom } from "./page-room";

export interface Env {
  DB: D1Database;
  OWNER_STORE: DurableObjectNamespace<OwnerStore>;
  WORKOS_CLIENT_IDS: string;
  COMPANION_HUB: DurableObjectNamespace<CompanionHub>;
  ORG_TELEMETRY: DurableObjectNamespace<OrgTelemetry>;
  TELEMETRY_CONTENT: R2Bucket;
  TELEMETRY_CONTENT_KEY?: string;
  TELEMETRY_RETENTION?: string;
  ARTIFACT_TOKEN_KEY?: string;
  ARTIFACT_TOKEN_KEY_PREV?: string;
  RL_PRESIGN?: RateLimit;
  RL_PUBLISH?: RateLimit;
  RL_INVITE?: RateLimit;
  RL_TOKEN_MINT?: RateLimit;
  PAGE_TOKEN_KEY?: string;
  PAGE_TOKEN_KEY_PREV?: string;
  PAGES_PURGE?: { enqueueTags(tags: string[]): Promise<void> };
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_TOPIC?: string;
  WORKOS_API_KEY?: string;
  WORKOS_WEBHOOK_SECRET?: string;
  /**
   * Local browser tests only: a WorkOS stand-in on loopback. Honoured only for
   * `http://127.0.0.1`, `localhost` or `[::1]` (`workos-base.ts`); unset in
   * staging and production.
   */
  WORKOS_API_BASE?: string;
  /**
   * The admin console's origin, such as `https://bridge-admin.agentclash.dev`.
   * Requests to it get the console's files (`console.ts`), and API responses
   * allow it, and only it, through CORS. Unset: no console and no CORS.
   */
  ADMIN_ORIGIN?: string;
  API_ORIGIN?: string;
  ASSETS?: Fetcher;
  PAGE_ROOM: DurableObjectNamespace<PageRoom>;
  OWNER_CATALOG: DurableObjectNamespace<OwnerCatalog>;
  PAGES_BUCKET: R2Bucket;
  PAGES_BUCKET_NAME?: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /**
   * Where artifacts open on the web, such as
   * `https://bridge-pages-staging.agentclash.dev` (D4). Unset, links use the
   * production host.
   */
  PAGES_ORIGIN?: string;
  EMAIL?: import("./org-telemetry").EmailSender;
  BUDGET_EMAIL_FROM?: string;
}
