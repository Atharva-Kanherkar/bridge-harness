import type { CompanionHub } from "./companion-hub";
import type { OrgTelemetry } from "./org-telemetry";
import type { OwnerCatalog } from "./owner-catalog";
import type { OwnerStore } from "./owner-store";
import type { PageRoom } from "./page-room";

export interface Env {
  DB: D1Database;
  OWNER_STORE: DurableObjectNamespace<OwnerStore>;
  /** Comma-separated WorkOS client ids whose tokens this Worker accepts. */
  WORKOS_CLIENT_IDS: string;
  /** One per person: their paired phones. */
  COMPANION_HUB: DurableObjectNamespace<CompanionHub>;
  /** One per organization: its agent telemetry (`org-telemetry.ts`). */
  ORG_TELEMETRY: DurableObjectNamespace<OrgTelemetry>;
  /**
   * Prompt and transcript bodies over 2 KB, encrypted per organization, at
   * `org/<org_id>/<yyyy-mm>/<event_id>`.
   */
  TELEMETRY_CONTENT: R2Bucket;
  /**
   * Base64 of 32 random bytes (`wrangler secret put TELEMETRY_CONTENT_KEY`).
   * It wraps each organization's data key for the bodies in R2. Unset, a batch
   * holding a body that must go to R2 answers 503
   * `telemetry_content_unavailable` and the rest of telemetry is unaffected.
   */
  TELEMETRY_CONTENT_KEY?: string;
  /**
   * `on` lets the daily telemetry retention run delete events past each
   * organization's window (#1436). Anything else, or unset, keeps every
   * event: a due run deletes nothing and waits a day.
   */
  TELEMETRY_RETENTION?: string;
  /**
   * Base64 of 32 random bytes (`wrangler secret put ARTIFACT_TOKEN_KEY`). It
   * encrypts each artifact's public link token so its owner can copy the link
   * again from any Mac. `_PREV` is read too while a key rotates. Unset,
   * turning a public link on or reading its URL answers 503
   * `artifacts_unavailable`; grants and invites are unaffected.
   */
  ARTIFACT_TOKEN_KEY?: string;
  ARTIFACT_TOKEN_KEY_PREV?: string;
  /** Edge rate limits (A12, `src/rate-limit.ts`). Unset, nothing is limited. */
  RL_PRESIGN?: RateLimit;
  RL_PUBLISH?: RateLimit;
  RL_INVITE?: RateLimit;
  RL_TOKEN_MINT?: RateLimit;
  RL_THEMES?: RateLimit;
  /** Artifact usage events (A12, `src/artifact-events.ts`). Unset, nothing is written. */
  ARTIFACTS_AE?: AnalyticsEngineDataset;
  /** The environment name on each event: `dev`, `staging` or `production`. */
  ARTIFACTS_ENV?: string;
  /** Operator triage of personal artifact reports (A12). Unset, `/v1/ops/*` answers 404. */
  ABUSE_REVIEWER_SECRET?: string;
  /**
   * Base64 of at least 32 random bytes (`wrangler secret put PAGE_TOKEN_KEY`):
   * signs page tokens for cloud sandbox agents (A6). Unset, minting answers
   * 503 `tokens_unavailable`. `PAGE_TOKEN_KEY_PREV` only verifies, for the
   * hour after a rotation.
   */
  PAGE_TOKEN_KEY?: string;
  PAGE_TOKEN_KEY_PREV?: string;
  /**
   * The `bridge-pages` Worker's revocation queue (A4). Absent, purges are
   * skipped: public pages already expire from the edge cache in 30 s.
   */
  PAGES_PURGE?: { enqueueTags(tags: string[]): Promise<void> };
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
  /** This API's own origin, which the console calls. */
  API_ORIGIN?: string;
  /** The console's built files (`admin/dist`). */
  ASSETS?: Fetcher;
  /** One per synced page: its Yjs log, snapshots and versions (`page-room.ts`). */
  PAGE_ROOM: DurableObjectNamespace<PageRoom>;
  /** One per owner: the change feed of its pages' heads (`owner-catalog.ts`). */
  OWNER_CATALOG: DurableObjectNamespace<OwnerCatalog>;
  /**
   * `bridge-pages-<env>`: compacted page state, version bundles and images,
   * under the keys in `docs/artifacts.md` (D2).
   */
  PAGES_BUCKET: R2Bucket;
  /** That bucket's name, for presigned upload URLs. */
  PAGES_BUCKET_NAME?: string;
  /**
   * An R2 S3 API token for presigned image uploads. Any of the three unset:
   * presign answers 503 `assets_unavailable` and the rest of notes sync works.
   */
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /**
   * Where artifacts open on the web, such as
   * `https://bridge-pages-staging.agentclash.dev` (D4). Unset, links use the
   * production host.
   */
  PAGES_ORIGIN?: string;
  /**
   * Cloudflare Email Service (`"send_email": [{ "name": "EMAIL" }]`) for
   * budget alerts (#1434), sent from `BUDGET_EMAIL_FROM` on an onboarded
   * domain. Either unset: an email alert fails with "Email is not set up",
   * shown on its budget, and Slack and webhook alerts are unaffected.
   */
  EMAIL?: import("./org-telemetry").EmailSender;
  BUDGET_EMAIL_FROM?: string;
}
