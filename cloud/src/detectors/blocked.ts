import type { Candidate, Facts, FindingSettings } from "./types";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A sign-in someone fixes at once is never a finding; trying again does not start the wait over. */
const LOGIN_GRACE_MS = 30 * MINUTE_MS;
const OUTAGE_WINDOW_MS = 2 * HOUR_MS;
const OUTAGE_REASONS = new Set(["capacity", "server_error", "connection"]);

/** A person whose last sign-in failure on a harness nothing has worked after. */
export function loginExpired(facts: Facts): Candidate[] {
  return facts.blocks.flatMap((block): Candidate[] => {
    if (block.reason !== "auth" || block.worked_since) return [];
    if (facts.nowMs - Date.parse(block.first_at) < LOGIN_GRACE_MS) return [];
    return [
      {
        detector: "login_expired",
        severity: "high",
        scope_kind: "person",
        scope_id: block.person_id,
        person_id: block.person_id,
        harness: block.harness,
        evidence: { failed_at: block.at, times: block.times, session_id: block.session_id },
      },
    ];
  });
}

/** A harness whose provider fails several people at once, and none of them got through since. */
export function providerDown(facts: Facts, settings: FindingSettings): Candidate[] {
  const blocked = new Map<string, Map<string, string>>();
  for (const block of facts.blocks) {
    if (!OUTAGE_REASONS.has(block.reason) || block.worked_since) continue;
    if (facts.nowMs - Date.parse(block.at) > OUTAGE_WINDOW_MS) continue;
    const people = blocked.get(block.harness) ?? new Map<string, string>();
    const seen = people.get(block.person_id);
    if (seen === undefined || seen < block.at) people.set(block.person_id, block.at);
    blocked.set(block.harness, people);
  }
  return [...blocked].flatMap(([harness, people]): Candidate[] => {
    if (people.size < settings.outage_people) return [];
    const since = [...people.values()].toSorted()[0] as string;
    return [
      {
        detector: "provider_down",
        severity: "high",
        scope_kind: "harness",
        scope_id: harness,
        person_id: null,
        harness,
        evidence: { people: people.size, since },
      },
    ];
  });
}

/** A person who ran into a plan limit on several days of the last week. */
export function limitDays(facts: Facts, settings: FindingSettings): Candidate[] {
  return facts.limits.flatMap((limit): Candidate[] => {
    const days = [...new Set(limit.days)].toSorted();
    if (days.length < settings.limit_days) return [];
    return [
      {
        detector: "limit_days",
        severity: "medium",
        scope_kind: "person",
        scope_id: limit.person_id,
        person_id: limit.person_id,
        harness: limit.harness,
        evidence: { days: days.length, last_day: days.at(-1) as string },
      },
    ];
  });
}
