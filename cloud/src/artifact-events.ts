/**
 * A12: artifact usage events in Workers Analytics Engine (`ARTIFACTS_AE`).
 *
 * Only code that runs can write, so a public page served from Workers Cache
 * leaves no row here. The cost report reads cached traffic from Workers
 * GraphQL instead (`scripts/cloud-cost-report.mjs`, docs/artifacts.md).
 *
 * One data point per event:
 * - blobs `[env, event, owner, org, status]`, where owner is `-` when the
 *   path never learns it, org is `none` for a personal page, and status is a
 *   bucket such as `2xx`;
 * - doubles `[count, bytes out, bytes in, cpu ms estimate]`;
 * - index `[owner]`.
 */

export const ARTIFACT_EVENTS = [
  "private_view",
  "private_ticket_mint",
  "public_cache_miss",
  "asset_commit",
  "bundle_publish",
  "snapshot_compact",
  "ws_connect",
  "report_submit",
] as const;

export type ArtifactEvent = (typeof ARTIFACT_EVENTS)[number];

/** The slice of `AnalyticsEngineDataset` these events use. */
export interface EventDataset {
  writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

export interface EventEnv {
  ARTIFACTS_AE?: EventDataset;
  ARTIFACTS_ENV?: string;
}

export interface EventFields {
  owner?: string | null;
  org?: string | null;
  status?: number;
  count?: number;
  bytesOut?: number;
  bytesIn?: number;
  cpuMs?: number;
}

function bucket(status: number | undefined): string {
  return status === undefined ? "-" : `${Math.floor(status / 100)}xx`;
}

/** Record one event. A missing binding writes nothing; a failed write never fails the request. */
export function recordEvent(env: EventEnv, event: ArtifactEvent, fields: EventFields = {}): void {
  const dataset = env.ARTIFACTS_AE;
  if (!dataset) return;
  const owner = fields.owner || "-";
  try {
    dataset.writeDataPoint({
      blobs: [env.ARTIFACTS_ENV || "dev", event, owner, fields.org || "none", bucket(fields.status)],
      doubles: [fields.count ?? 1, fields.bytesOut ?? 0, fields.bytesIn ?? 0, fields.cpuMs ?? 0],
      indexes: [owner.slice(0, 96)],
    });
  } catch (error) {
    console.log(JSON.stringify({ event: "artifact_event_failed", name: event, error: String(error).slice(0, 200) }));
  }
}
