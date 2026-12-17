import type { TelemetryLevel } from "../policy";
import { limitDays, loginExpired, providerDown } from "./blocked";
import { harnessSilent, personSilent } from "./silent";
import { spendJump } from "./spend";
import { toolFailing } from "./tools";
import { DETECTOR_LEVEL, DETECTORS, type Candidate, type Detector, type Facts, type FindingSettings, type Rule } from "./types";

const RULES: Record<Detector, Rule> = {
  login_expired: loginExpired,
  provider_down: providerDown,
  limit_days: limitDays,
  spend_jump: spendJump,
  tool_failing: toolFailing,
  harness_silent: harnessSilent,
  person_silent: personSilent,
};

/** The rules that may run or be shown at a level: none while telemetry is Off. */
export const detectorsAt = (level: TelemetryLevel): Detector[] => DETECTORS.filter((detector) => level >= DETECTOR_LEVEL[detector]);

/** The rules a run uses: those the level allows, less the ones turned off. */
export const activeDetectors = (level: TelemetryLevel, settings: FindingSettings): Detector[] =>
  detectorsAt(level).filter((detector) => !settings.off.includes(detector));

/** Everything the active rules find in `facts`, in the rules' order. */
export function detect(facts: Facts, settings: FindingSettings, level: TelemetryLevel): Candidate[] {
  return activeDetectors(level, settings).flatMap((detector) => RULES[detector](facts, settings));
}

export { SPEND_BASELINE_DAYS } from "./spend";
export * from "./types";
