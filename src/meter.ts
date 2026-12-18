import type { RateWindow } from "./usage";

export type PaceStage =
  | "on_track"
  | "slightly_ahead"
  | "ahead"
  | "far_ahead"
  | "slightly_behind"
  | "behind"
  | "far_behind";

export interface MeterPace {
  stage: PaceStage;
  deltaPercent: number;
  expectedUsedPercent: number;
  actualUsedPercent: number;
  etaSeconds?: number;
  willLastToReset: boolean;
  speedMultiplierToReset?: number;
}

const clamp = (value: number, lower: number, upper: number): number =>
  Math.min(upper, Math.max(lower, value));

function paceStage(delta: number): PaceStage {
  const absolute = Math.abs(delta);
  if (absolute <= 2) return "on_track";
  if (absolute <= 6) return delta >= 0 ? "slightly_ahead" : "slightly_behind";
  if (absolute <= 12) return delta >= 0 ? "ahead" : "behind";
  return delta >= 0 ? "far_ahead" : "far_behind";
}

function resetsAtMs(window: RateWindow, nowMs: number, resetsAt?: string | null): number | undefined {
  if (resetsAt) {
    const parsed = Date.parse(resetsAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const direct = window.resetsInSeconds;
  if (direct != null && Number.isFinite(direct) && direct > 0) return nowMs + direct * 1000;
  return undefined;
}

export function paceWeekly(window: RateWindow, nowMs: number = Date.now(), resetsAt?: string | null): MeterPace | undefined {
  const reset = resetsAtMs(window, nowMs, resetsAt);
  if (reset == null) return undefined;
  const minutes = window.windowMinutes ?? 10_080;
  if (!Number.isFinite(minutes) || minutes <= 0) return undefined;
  const duration = minutes * 60_000;
  const timeUntilReset = reset - nowMs;
  if (!(timeUntilReset > 0) || timeUntilReset > duration) return undefined;
  const elapsed = clamp(duration - timeUntilReset, 0, duration);
  const expected = clamp((elapsed / duration) * 100, 0, 100);
  const actual = clamp(window.usedPercent, 0, 100);
  if (elapsed === 0 && actual > 0) return undefined;
  const delta = actual - expected;
  const projectedRemaining = elapsed > 0 ? (actual * timeUntilReset) / elapsed : 0;
  const remainingCapacity = 100 - actual;
  const speedMultiplierToReset =
    remainingCapacity > 0 && projectedRemaining > 0 && Number.isFinite(remainingCapacity / projectedRemaining)
      ? remainingCapacity / projectedRemaining
      : undefined;
  let etaSeconds: number | undefined;
  let willLastToReset = false;
  if (actual >= 100) {
    etaSeconds = 0;
  } else if (elapsed > 0 && actual > 0) {
    const rate = actual / (elapsed / 1000);
    if (rate > 0) {
      const candidate = (100 - actual) / rate;
      if (candidate >= timeUntilReset / 1000) willLastToReset = true;
      else etaSeconds = candidate;
    }
  } else if (elapsed > 0) {
    willLastToReset = true;
  }
  return { stage: paceStage(delta), deltaPercent: delta, expectedUsedPercent: expected, actualUsedPercent: actual, etaSeconds, willLastToReset, speedMultiplierToReset };
}

export function paceVisible(window: RateWindow, nowMs: number = Date.now(), weeklyMenuToken = false): boolean {
  const resetsAt = resetsAtMs(window, nowMs);
  if (resetsAt == null) return false;
  const minutes = window.windowMinutes ?? 10_080;
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  const duration = minutes * 60_000;
  const elapsed = duration - (resetsAt - nowMs);
  if (elapsed <= 0) return false;
  return elapsed / duration >= (weeklyMenuToken && minutes === 10_080 ? 0.01 : 0.03);
}

export function paceLabel(pace: MeterPace): string {
  const delta = Math.round(pace.deltaPercent);
  const head =
    pace.stage === "on_track"
      ? "on pace"
      : pace.deltaPercent >= 0
        ? `${delta}% in deficit`
        : `${Math.abs(delta)}% in reserve`;
  const tail =
    pace.actualUsedPercent >= 100
      ? "limit reached"
      : pace.willLastToReset
        ? "lasts until reset"
        : pace.etaSeconds != null
          ? `runs out in ${compactDuration(pace.etaSeconds)}`
          : "reset timing only";
  return `${head} · ${tail}`;
}

export function pacePhrase(pace: MeterPace): string {
  const head =
    pace.stage === "on_track"
      ? "on pace"
      : pace.deltaPercent >= 0
        ? "ahead of pace"
        : "under pace";
  const tail =
    pace.actualUsedPercent >= 100
      ? "limit reached"
      : pace.willLastToReset
        ? "lasts to reset"
        : pace.etaSeconds != null
          ? `runs out in ${compactDuration(pace.etaSeconds)}`
          : undefined;
  return tail ? `${head} · ${tail}` : head;
}

export function paceTokenDelta(pace: MeterPace): string {
  const rounded = Math.round(pace.deltaPercent);
  return `${rounded >= 0 ? "+" : ""}${rounded}%`;
}

function compactDuration(seconds: number): string {
  const total = Math.round(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return "soon";
}

export type AdaptiveReason =
  | "constrained"
  | "recentInteraction"
  | "warm"
  | "codingActivity"
  | "idle"
  | "longIdle";

export interface AdaptiveInput {
  nowMs: number;
  lastMenuOpenMs?: number | null;
  lastCodingActivityMs?: number | null;
  lowPowerMode: boolean;
  thermallyConstrained: boolean;
  agentAware: boolean;
}

export function adaptiveDelay(input: AdaptiveInput): { delayMs: number; reason: AdaptiveReason } {
  const MINUTE = 60_000;
  if (input.lowPowerMode || input.thermallyConstrained) return { delayMs: 30 * MINUTE, reason: "constrained" };
  if (input.lastMenuOpenMs != null) {
    const age = input.nowMs - input.lastMenuOpenMs;
    if (age <= 5 * MINUTE) return { delayMs: 2 * MINUTE, reason: "recentInteraction" };
    if (age <= 60 * MINUTE) return { delayMs: 5 * MINUTE, reason: "warm" };
    if (age <= 4 * 60 * MINUTE) {
      if (input.agentAware && input.lastCodingActivityMs != null && input.nowMs - input.lastCodingActivityMs < 5 * MINUTE) {
        return { delayMs: 5 * MINUTE, reason: "codingActivity" };
      }
      return { delayMs: 15 * MINUTE, reason: "idle" };
    }
    return { delayMs: 30 * MINUTE, reason: "longIdle" };
  }
  if (input.agentAware && input.lastCodingActivityMs != null && input.nowMs - input.lastCodingActivityMs < 5 * MINUTE) {
    return { delayMs: 5 * MINUTE, reason: "codingActivity" };
  }
  return { delayMs: 30 * MINUTE, reason: "longIdle" };
}

export const METER_NOMINAL_INTERVAL_MS = 5 * 60_000;
