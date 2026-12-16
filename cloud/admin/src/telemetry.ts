import type { Policy, TelemetryLevel } from "./api";

/**
 * The capture levels for agent telemetry, in order. Each records everything
 * the one before it does, plus what `adds` names.
 */
export const TELEMETRY_LEVELS: readonly { level: TelemetryLevel; name: string; adds: string }[] = [
  { level: 0, name: "Off", adds: "Nothing leaves members' Macs." },
  {
    level: 1,
    name: "Usage",
    adds: "Sessions, turns, tokens, cost, models, harness, plan limit readings, active minutes, repository name.",
  },
  {
    level: 2,
    name: "Activity",
    adds: "Tool, MCP server, skill and subagent names with outcome and duration, approvals, linked PRs, why a turn failed.",
  },
  { level: 3, name: "Prompts", adds: "The text of the person's own prompts, secrets stripped on the Mac." },
  { level: 4, name: "Transcripts", adds: "Agent replies and tool input and output, secrets stripped, size capped." },
];

export const levelName = (level: number): string => TELEMETRY_LEVELS[level]?.name ?? `Level ${level}`;

/** "Usage, Activity and Prompts": every level recorded at `level`. */
export function recordedNames(level: number): string {
  const names = TELEMETRY_LEVELS.slice(1, level + 1).map((item) => item.name);
  if (names.length <= 1) return names[0] ?? "nothing";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Raising to Prompts or Transcripts asks the admin to type the level's name. */
export function typedConfirmation(before: number, after: number): string | null {
  return after >= 3 && after > before ? levelName(after).toLowerCase() : null;
}

export const VISIBILITY_OPTIONS: { value: Policy["telemetry_member_visibility"]; label: string }[] = [
  { value: "own", label: "Only their own usage" },
  { value: "team_totals", label: "Their own usage and their team's totals" },
  { value: "org_totals", label: "Their own usage and the organization's totals" },
];

export const READER_OPTIONS: { value: Policy["telemetry_content_readers"]; label: string }[] = [
  { value: "org_admins", label: "Org owners and admins" },
  { value: "org_and_team_admins", label: "Org owners and admins, and team admins for their own teams" },
];

/** One repository pattern per line, lowercased as Bridge Cloud saves them, blank lines dropped. */
export function parseRepositories(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
}
