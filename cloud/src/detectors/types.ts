/**
 * What the "Needs attention" rules (#1439) read and what they find. The store
 * gathers the facts with SQL (`finding-store.ts`); every rule is a pure
 * function of them and the organization's settings, so each can be tested and
 * replayed on its own.
 */

export const DETECTORS = [
  "login_expired",
  "provider_down",
  "limit_days",
  "spend_jump",
  "tool_failing",
  "harness_silent",
  "person_silent",
] as const;
export type Detector = (typeof DETECTORS)[number];

export type Severity = "high" | "medium" | "low";

/**
 * The capture level each rule needs. `limit_days` also reads failed turns from
 * Activity, and works on plan readings alone below it.
 */
export const DETECTOR_LEVEL: Record<Detector, 1 | 2> = {
  login_expired: 2,
  provider_down: 2,
  limit_days: 1,
  spend_jump: 1,
  tool_failing: 2,
  harness_silent: 1,
  person_silent: 1,
};

/** Thresholds an org admin may change, and the rules they turned off or asked an alert for. */
export interface FindingSettings {
  /** `provider_down`: people blocked at once. */
  outage_people: number;
  /** `limit_days`: days of the last 7 that hit a plan limit. */
  limit_days: number;
  /** `spend_jump`: times the person's usual day. */
  spend_times: number;
  /** `spend_jump`: a day under this never counts. */
  spend_floor_microusd: number;
  /** `tool_failing`: calls with a known outcome, percent failed, and people it failed for. */
  tool_min_calls: number;
  tool_fail_percent: number;
  tool_people: number;
  /** `harness_silent`: people who used it in its last week, and full working days of nothing. */
  silent_people: number;
  silent_days: number;
  /** `person_silent`: full working days of nothing. */
  person_silent_days: number;
  off: Detector[];
  alerts: Detector[];
}

export const DEFAULT_FINDING_SETTINGS: FindingSettings = {
  outage_people: 2,
  limit_days: 3,
  spend_times: 3,
  spend_floor_microusd: 20_000_000,
  tool_min_calls: 10,
  tool_fail_percent: 50,
  tool_people: 2,
  silent_people: 3,
  silent_days: 2,
  person_silent_days: 5,
  off: [],
  alerts: [],
};

type NumberSetting = Exclude<keyof FindingSettings, "off" | "alerts">;

/** What each number may be. The days stay inside what one run reads back (`LOOKBACK_DAYS`). */
export const SETTING_RANGES: Record<NumberSetting, readonly [min: number, max: number]> = {
  outage_people: [1, 1000],
  limit_days: [1, 7],
  spend_times: [2, 100],
  spend_floor_microusd: [0, 1_000_000_000_000],
  tool_min_calls: [1, 100_000],
  tool_fail_percent: [1, 100],
  tool_people: [1, 1000],
  silent_people: [1, 1000],
  silent_days: [1, 10],
  person_silent_days: [1, 20],
};

export const FINDING_SETTING_KEYS = [...(Object.keys(SETTING_RANGES) as NumberSetting[]), "off", "alerts"] as const;

/**
 * `current` with the fields of `patch` that are given, or the first field that
 * is wrong. Unknown fields are the caller's to refuse.
 */
export function mergeFindingSettings(
  current: FindingSettings,
  patch: Record<string, unknown>,
): { settings: FindingSettings } | { field: string; reason: string } {
  const next: FindingSettings = { ...current };
  for (const [key, [min, max]] of Object.entries(SETTING_RANGES) as [NumberSetting, readonly [number, number]][]) {
    const value = patch[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      return { field: key, reason: `a whole number from ${min} to ${max}` };
    }
    next[key] = value;
  }
  for (const key of ["off", "alerts"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || !value.every((item) => (DETECTORS as readonly unknown[]).includes(item))) {
      return { field: key, reason: `a list of ${DETECTORS.join(", ")}` };
    }
    next[key] = DETECTORS.filter((detector) => value.includes(detector));
  }
  return { settings: next };
}

// ---------------------------------------------------------------------- facts

/** The last failure of one kind a person hit on a harness, and the run of them since a turn last worked. */
export type BlockFact = {
  person_id: string;
  harness: string;
  reason: string;
  /** When it last happened. */
  at: string;
  /** The first since it last worked, within 72 hours, and how many. */
  first_at: string;
  times: number;
  session_id: string | null;
  worked_since: boolean;
};

/** The days of the last 7 on which a person hit a plan limit on a harness. */
export interface LimitFact {
  person_id: string;
  harness: string;
  days: string[];
}

/** What a person's agents used on one day, at list price. */
export type SpendDay = {
  person_id: string;
  day: string;
  microusd: number;
  /** The part billed to API keys. */
  api_key_microusd: number;
};

/** One MCP server's calls for one person, today and yesterday. */
export type ToolFact = {
  server: string;
  person_id: string;
  outcomes: number;
  failures: number;
};

/** The last day a harness or a person was seen, and how busy the days up to it were. */
export type HarnessSeen = {
  harness: string;
  last_day: string;
  /** People who used it in the 7 days up to `last_day`. */
  people: number;
};

export type PersonSeen = {
  person_id: string;
  last_day: string;
  /** Days with activity in the 14 up to `last_day`. */
  active_days: number;
};

export interface Facts {
  nowMs: number;
  blocks: BlockFact[];
  limits: LimitFact[];
  spend: SpendDay[];
  tools: ToolFact[];
  harnesses: HarnessSeen[];
  people: PersonSeen[];
}

/** Days of rollups a run reads: the longest silence a setting allows, with the two weeks before it. */
export const LOOKBACK_DAYS = 60;
/** How far back a failed turn can still mean someone is blocked. */
export const BLOCKED_HOURS = 72;

// ------------------------------------------------------------------- findings

export type SessionCost = {
  session_id: string;
  microusd: number;
};

/** What each rule saw, in figures. Never a person id: `person_id` is the finding's own. */
export interface Evidence {
  login_expired: { failed_at: string; times: number; session_id: string | null };
  provider_down: { people: number; since: string };
  limit_days: { days: number; last_day: string };
  spend_jump: {
    day: string;
    microusd: number;
    usual_microusd: number;
    times: number;
    api_key_microusd: number;
    /** The sessions that used the most that day; the store fills them in. */
    sessions: SessionCost[];
  };
  tool_failing: { calls: number; failures: number; people: number };
  harness_silent: { people: number; last_day: string; days: number };
  person_silent: { active_days: number; last_day: string; days: number };
}

export type Candidate = {
  [D in Detector]: {
    detector: D;
    severity: Severity;
    /** Who, which harness or which tool it is about. */
    scope_kind: "person" | "harness" | "tool";
    scope_id: string;
    person_id: string | null;
    /** The harness, or '' when the finding is not about one. */
    harness: string;
    evidence: Evidence[D];
  };
}[Detector];

export type Rule = (facts: Facts, settings: FindingSettings) => Candidate[];
