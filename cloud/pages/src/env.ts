import type { PurgeQueue } from "./purge-queue";

/** Bindings of the `bridge-pages` Worker (`docs/artifacts.md`, A4). */
export interface PagesEnv {
  /** Edge rate limits (A12, `../../src/rate-limit.ts`). Unset, nothing is limited. */
  RL_AUTH?: RateLimit;
  RL_PUBLIC_MISS?: RateLimit;
  /** Per person: access requests and invite accepts from the web. */
  RL_INVITE?: RateLimit;
  /** Per person: the private gate's full recheck on the primary, which mints a ticket. */
  RL_TOKEN_MINT?: RateLimit;
  RL_REPORT?: RateLimit;
  /** Artifact usage events (A12, `src/artifact-events.ts`). Unset, nothing is written. */
  ARTIFACTS_AE?: AnalyticsEngineDataset;
  /** The environment name on each event: `dev`, `staging` or `production`. */
  ARTIFACTS_ENV?: string;
  /** Turnstile on the report page (A12). The site key is public; unset secret answers 503. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Keys the daily reporter IP hash; falls back to `VIEWER_TICKET_KEY`. */
  REPORT_IP_SALT?: string;
  /** The same D1 database as `bridge-cloud`; every access read uses the primary. */
  DB: D1Database;
  /** Published bundles and image assets (`artifacts/<id>/versions/<hash>.json`, `owners/<id>/assets/<sha>`). */
  PAGES_BUCKET: R2Bucket;
  /** The viewer's built `index.html`, used as the page template. */
  ASSETS: Fetcher;
  /** One global queue of revocation cache tags. */
  PURGE_QUEUE: DurableObjectNamespace<PurgeQueue>;
  /**
   * This Worker's own default entrypoint, so the queue purges through
   * `PublicPages`: a Workers Cache purge reaches only the entrypoint that
   * issues it.
   */
  SELF?: Service<import("./index").PublicPages>;
  /**
   * `bridge-cloud`'s page rooms (A8 comments), bound across scripts in
   * staging and production. Absent (local dev), comment routes answer 503.
   */
  PAGE_ROOM?: DurableObjectNamespace<import("../../src/page-room").PageRoom>;
  /** This host's origin, such as `https://bridge-pages.agentclash.dev`. */
  PAGES_ORIGIN?: string;
  /**
   * The interactive blocks' host (A9), `bridge-sandbox-<env>` on a site
   * outside this one. Unset, HTML blocks show their notice instead.
   */
  SANDBOX_ORIGIN?: string;
  /** The AuthKit client the browser signs in with. */
  WORKOS_CLIENT_ID?: string;
  /** Server-only: trades the sign-in code, reads a user's verified email. */
  WORKOS_API_KEY?: string;
  WORKOS_API_BASE?: string;
  /** Signs the session, sign-in and ticket cookies (at least 32 characters). */
  VIEWER_TICKET_KEY?: string;
  /** The key before the last rotation, still accepted until its cookies expire. */
  VIEWER_TICKET_KEY_PREV?: string;
}
