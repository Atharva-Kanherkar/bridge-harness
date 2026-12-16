import type { FindingRule } from "./api";

/** Words the "Needs attention" list and its settings share (#1439). */

/** Each rule in a few words, for the settings and for what a level leaves out. */
export const RULE_LABELS: Record<FindingRule, string> = {
  login_expired: "Sign-in stopped working",
  provider_down: "Provider outage",
  limit_days: "Plan limit reached often",
  spend_jump: "Unusual spend",
  tool_failing: "Failing MCP server",
  harness_silent: "Agent stopped reporting",
  person_silent: "Person went quiet",
};

/** "5 minutes ago", in the largest whole unit. */
export function agoLabel(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
