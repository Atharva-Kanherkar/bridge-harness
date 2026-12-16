import { dayOfMs } from "../budgets";
import { addDays } from "../seat-cost";
import type { Candidate, Facts, FindingSettings, SpendDay } from "./types";

/** Days a person's usual day is read from, and how many of them must have used something. */
export const SPEND_BASELINE_DAYS = 28;
const MIN_ACTIVE_DAYS = 7;

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

/**
 * A person whose day cost far more than their own usual day, at list price.
 * Today first, then yesterday, so a jump late in the evening is still seen in
 * the morning. Someone with too few active days has no usual day yet.
 */
export function spendJump(facts: Facts, settings: FindingSettings): Candidate[] {
  const byPerson = new Map<string, SpendDay[]>();
  for (const row of facts.spend) {
    if (row.microusd <= 0) continue;
    const days = byPerson.get(row.person_id);
    if (days) days.push(row);
    else byPerson.set(row.person_id, [row]);
  }
  const today = dayOfMs(facts.nowMs);
  return [...byPerson].flatMap(([personId, days]): Candidate[] => {
    for (const day of [today, addDays(today, -1)]) {
      const spent = days.find((row) => row.day === day);
      if (!spent || spent.microusd < settings.spend_floor_microusd) continue;
      const from = addDays(day, -SPEND_BASELINE_DAYS);
      const before = days.filter((row) => row.day >= from && row.day < day).map((row) => row.microusd);
      if (before.length < MIN_ACTIVE_DAYS) continue;
      const usual = median(before);
      if (spent.microusd <= usual * settings.spend_times) continue;
      return [
        {
          detector: "spend_jump",
          severity: "medium",
          scope_kind: "person",
          scope_id: personId,
          person_id: personId,
          harness: "",
          evidence: {
            day,
            microusd: spent.microusd,
            usual_microusd: Math.round(usual),
            times: Math.round((spent.microusd / usual) * 10) / 10,
            api_key_microusd: spent.api_key_microusd,
            sessions: [],
          },
        },
      ];
    }
    return [];
  });
}
