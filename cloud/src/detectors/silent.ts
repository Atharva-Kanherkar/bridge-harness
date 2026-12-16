import { dayOfMs } from "../budgets";
import { workingDaysBetween } from "./days";
import type { Candidate, Facts, FindingSettings } from "./types";

/** Days of the 14 before someone went quiet that they must have been active on. */
const PERSON_ACTIVE_DAYS = 5;

/** A harness several people used that has sent nothing for full working days. */
export function harnessSilent(facts: Facts, settings: FindingSettings): Candidate[] {
  const today = dayOfMs(facts.nowMs);
  return facts.harnesses.flatMap((seen): Candidate[] => {
    const days = workingDaysBetween(seen.last_day, today);
    if (seen.people < settings.silent_people || days < settings.silent_days) return [];
    return [
      {
        detector: "harness_silent",
        severity: "medium",
        scope_kind: "harness",
        scope_id: seen.harness,
        person_id: null,
        harness: seen.harness,
        evidence: { people: seen.people, last_day: seen.last_day, days },
      },
    ];
  });
}

/** A person who used agents most days and has sent nothing for full working days. */
export function personSilent(facts: Facts, settings: FindingSettings): Candidate[] {
  const today = dayOfMs(facts.nowMs);
  return facts.people.flatMap((seen): Candidate[] => {
    const days = workingDaysBetween(seen.last_day, today);
    if (seen.active_days < PERSON_ACTIVE_DAYS || days < settings.person_silent_days) return [];
    return [
      {
        detector: "person_silent",
        severity: "low",
        scope_kind: "person",
        scope_id: seen.person_id,
        person_id: seen.person_id,
        harness: "",
        evidence: { active_days: seen.active_days, last_day: seen.last_day, days },
      },
    ];
  });
}
