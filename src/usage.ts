import type { AgentEvent } from "./types";
import { readWireKind } from "./transcript/wire";

export interface RateWindow {
  id: string;
  label: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsInSeconds?: number;
  resetsLabel?: string;
  fresh?: boolean;
  source: MetricSource;
}

export type MetricSource = "reported" | "measured" | "estimated";

export interface UsageSnapshot {
  windows: RateWindow[];
  contextPercent?: number;
  totalTokens?: number;
  costUsd?: number;
  planType?: string;
  model?: string;
  source: MetricSource;
  capturedAt: string;
}

export type UsageProvider = "claude" | "codex" | "cursor" | "opencode" | "antigravity";

export interface AccountUsagePayload {
  provider: UsageProvider;
  rateLimits: Record<string, unknown>;
}

type Dict = Record<string, unknown>;

export type ContextPressureLevel = "unknown" | "healthy" | "elevated" | "high" | "critical";

export interface ContextPressure {
  level: ContextPressureLevel;
  label: string;
  explanation: string;
  percent?: number;
}

function isDict(value: unknown): value is Dict {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function pick(source: Dict | undefined, keys: string[]): unknown {
  if (!source) return undefined;
  for (const key of keys) if (key in source) return source[key];
  return undefined;
}

function pickNumber(source: Dict | undefined, keys: string[]): number | undefined {
  return num(pick(source, keys));
}

function findRateLimits(data: Dict, depth = 0): Dict | undefined {
  const direct = pick(data, ["rate_limits", "rateLimits"]);
  if (isDict(direct)) return direct;
  if (depth > 3) return undefined;
  for (const value of Object.values(data)) {
    if (isDict(value)) {
      const nested = findRateLimits(value, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

export function windowLabel(id: string, windowMinutes?: number): string {
  if (windowMinutes == null || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return id.charAt(0).toUpperCase() + id.slice(1);
  }
  if (windowMinutes < 60) return `${Math.round(windowMinutes)}m`;
  if (windowMinutes === 1440) return "Daily";
  if (windowMinutes === 10080) return "Weekly";
  if (windowMinutes < 1440) {
    const hours = windowMinutes / 60;
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
  }
  const days = Math.round(windowMinutes / 1440);
  return days === 7 ? "Weekly" : `${days}d`;
}

export function formatReset(seconds?: number): string | undefined {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `resets in ${days}d ${hours}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes}m`;
  if (minutes > 0) return `resets in ${minutes}m`;
  return "resets soon";
}

function windowFrom(id: string, value: Dict, nowMs: number, source: MetricSource): RateWindow | undefined {
  const usedPercent = pickNumber(value, ["used_percent", "usedPercent", "percent_used", "percentUsed", "percent"]);
  if (usedPercent == null) return undefined;
  const windowMinutes = pickNumber(value, ["window_minutes", "windowMinutes", "window_duration_mins", "windowDurationMins", "window_size_minutes", "windowSizeMinutes"]);
  let resetsInSeconds = pickNumber(value, ["resets_in_seconds", "resetsInSeconds", "reset_in_seconds", "seconds_to_reset", "secondsToReset"]);
  if (resetsInSeconds == null) {
    const resetsAt = pickNumber(value, ["resets_at", "resetsAt", "reset_at"]);
    if (resetsAt != null) {
      const resetsAtMs = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
      const delta = (resetsAtMs - nowMs) / 1000;
      if (delta > 0) resetsInSeconds = delta;
    }
  }
  const explicit = pick(value, ["label"]);
  const label = typeof explicit === "string" && explicit.trim() ? explicit : windowLabel(id, windowMinutes);
  const resetsRaw = pick(value, ["resets_label", "resetsLabel"]);
  const resetsLabel = typeof resetsRaw === "string" && resetsRaw.trim() ? resetsRaw : undefined;
  const fresh = pick(value, ["fresh"]) === true;
  return { id, label, usedPercent, windowMinutes, resetsInSeconds, resetsLabel, fresh: fresh || undefined, source };
}

export function extractUsageSnapshot(data: unknown): UsageSnapshot | null {
  if (!isDict(data)) return null;
  const usage = isDict(data.usage) ? data.usage : undefined;
  const sourceRaw = pick(data, ["metric_source", "metricSource"]);
  const source: MetricSource = sourceRaw === "measured" || sourceRaw === "estimated" ? sourceRaw : "reported";

  const windows: RateWindow[] = [];
  const rateLimits = findRateLimits(data);
  if (rateLimits) {
    const nowMs = Date.now();
    for (const [id, value] of Object.entries(rateLimits)) {
      if (isDict(value)) {
        const window = windowFrom(id, value, nowMs, source);
        if (window) windows.push(window);
      }
    }
    windows.sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  }

  const contextPercent = pickNumber(data, ["context_percent", "contextPercent"]) ?? pickNumber(usage, ["context_percent", "contextPercent"]);
  const input = pickNumber(usage, ["input_tokens", "inputTokens"]);
  const output = pickNumber(usage, ["output_tokens", "outputTokens"]);
  const totalTokens = pickNumber(usage, ["total_tokens", "totalTokens"]) ?? (input != null || output != null ? (input ?? 0) + (output ?? 0) : undefined);
  const costUsd = pickNumber(data, ["total_cost_usd", "totalCostUsd", "cost_usd", "costUsd"]) ?? pickNumber(usage, ["total_cost_usd", "totalCostUsd"]);

  const planRaw = rateLimits ? pick(rateLimits, ["planType", "plan_type", "plan"]) : undefined;
  const planType = typeof planRaw === "string" && planRaw.trim() && planRaw.toLowerCase() !== "unknown" ? planRaw : undefined;
  const modelRaw = pick(data, ["model", "model_id", "modelId"]) ?? pick(usage, ["model", "model_id", "modelId"]);
  const model = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw : undefined;
  const snapshot: UsageSnapshot = { windows, contextPercent, totalTokens, costUsd, planType, model, source, capturedAt: new Date().toISOString() };
  const hasSignal = windows.length > 0 || contextPercent != null || totalTokens != null || costUsd != null;
  return hasSignal ? snapshot : null;
}

export function contextPressure(percent?: number): ContextPressure {
  if (percent == null || !Number.isFinite(percent)) {
    return { level: "unknown", label: "Context unknown", explanation: "No context measurement has been recorded for this work unit." };
  }
  const clamped = clampPercent(percent);
  if (clamped >= 90) return { level: "critical", label: "Critical pressure", percent: clamped, explanation: "At least 90% of the context window is occupied; compaction or a fresh work unit is recommended." };
  if (clamped >= 75) return { level: "high", label: "High pressure", percent: clamped, explanation: "At least 75% of the context window is occupied; degradation risk is increasing." };
  if (clamped >= 60) return { level: "elevated", label: "Elevated pressure", percent: clamped, explanation: "At least 60% of the context window is occupied; keep the next handoff concise." };
  return { level: "healthy", label: "Healthy context", percent: clamped, explanation: "Context use is below the 60% pressure threshold." };
}

export function latestUsageSnapshot(events: AgentEvent[]): UsageSnapshot | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (readWireKind(events[index].kind) === "usage.updated") {
      const snapshot = extractUsageSnapshot(events[index].data);
      if (snapshot) return snapshot;
    }
  }
  return null;
}
