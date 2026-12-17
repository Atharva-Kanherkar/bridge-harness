// The hourly cron (#1436): wake each organization's telemetry store once a
// day, so a store no request has opened since a deploy still sets its
// retention run and alarm. Each hour wakes the organizations whose id hashes
// to it, a twenty-fourth of them, a few at a time.

import type { Env } from "./env";

/** Stores one cron run opens at once. */
const WAKE_AT_ONCE = 50;

/** The UTC hour `orgId` is woken in: FNV-1a of its id, mod 24. */
export function wakeHourOf(orgId: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < orgId.length; at += 1) {
    hash ^= orgId.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 24;
}

/** Wake this hour's stores, deleted organizations' too, so their retention run erases them. Returns how many answered. */
export async function wakeTelemetryStores(env: Env, nowMs: number): Promise<{ woken: number; failed: number }> {
  const hour = new Date(nowMs).getUTCHours();
  let results: { id: string }[];
  try {
    ({ results } = await env.DB.prepare("SELECT id FROM organizations").all<{ id: string }>());
  } catch {
    console.log(JSON.stringify({ event: "telemetry_wake", code: "wake_failed" }));
    return { woken: 0, failed: 1 };
  }
  const due = results.map((row) => row.id).filter((id) => wakeHourOf(id) === hour);
  let woken = 0;
  let failed = 0;
  for (let start = 0; start < due.length; start += WAKE_AT_ONCE) {
    const settled = await Promise.allSettled(
      due.slice(start, start + WAKE_AT_ONCE).map((orgId) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId)).wake(orgId, nowMs)),
    );
    for (const result of settled) {
      const refused = result.status === "fulfilled" && typeof result.value === "object" && result.value !== null && "refused" in result.value;
      if (result.status === "fulfilled" && !refused) woken += 1;
      else failed += 1;
    }
  }
  if (failed > 0) console.log(JSON.stringify({ event: "telemetry_wake", code: "wake_failed" }));
  return { woken, failed };
}
