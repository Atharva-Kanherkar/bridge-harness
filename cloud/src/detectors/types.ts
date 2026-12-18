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

export const DETECTOR_LEVEL: Record<Detector, 1 | 2> = {
  login_expired: 2,
  provider_down: 2,
  limit_days: 1,
  spend_jump: 1,
  tool_failing: 2,
  harness_silent: 1,
  person_silent: 1,
};

export interface FindingSettings {
  outage_people: number;
  limit_days: number;
  spend_times: number;
  spend_floor_microusd: number;
  tool_min_calls: number;
  tool_fail_percent: number;
  tool_people: number;
  silent_people: number;
  silent_days: number;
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

export type BlockFact = {
  person_id: string;
  harness: string;
  reason: string;
  at: string;
  first_at: string;
  times: number;
  session_id: string | null;
  worked_since: boolean;
};

export interface LimitFact {
  person_id: string;
  harness: string;
  days: string[];
}

export type SpendDay = {
  person_id: string;
  day: string;
  microusd: number;
  api_key_microusd: number;
};

export type ToolFact = {
  server: string;
  person_id: string;
  outcomes: number;
  failures: number;
};

export type HarnessSeen = {
  harness: string;
  last_day: string;
  people: number;
};

export type PersonSeen = {
  person_id: string;
  last_day: string;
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

export const LOOKBACK_DAYS = 60;
export const BLOCKED_HOURS = 72;

export type SessionCost = {
  session_id: string;
  microusd: number;
};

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
    scope_kind: "person" | "harness" | "tool";
    scope_id: string;
    person_id: string | null;
    harness: string;
    evidence: Evidence[D];
  };
}[Detector];

export type Rule = (facts: Facts, settings: FindingSettings) => Candidate[];
