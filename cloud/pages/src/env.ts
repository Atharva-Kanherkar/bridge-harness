import type { PurgeQueue } from "./purge-queue";

export interface PagesEnv {
  RL_AUTH?: RateLimit;
  RL_PUBLIC_MISS?: RateLimit;
  RL_INVITE?: RateLimit;
  RL_TOKEN_MINT?: RateLimit;
  DB: D1Database;
  PAGES_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  PURGE_QUEUE: DurableObjectNamespace<PurgeQueue>;
  SELF?: Service<import("./index").PublicPages>;
  PAGE_ROOM?: DurableObjectNamespace<import("../../src/page-room").PageRoom>;
  /** This host's origin, such as `https://bridge-pages.agentclash.dev`. */
  PAGES_ORIGIN?: string;
  SANDBOX_ORIGIN?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  WORKOS_API_BASE?: string;
  VIEWER_TICKET_KEY?: string;
  VIEWER_TICKET_KEY_PREV?: string;
}
