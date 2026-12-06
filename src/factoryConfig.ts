// Reading `factory/config_validate`'s answer for the factory file editor:
// the policy fields people see, who set each one, and which problems come
// from the organization's locked rules.
import type { FactoryConfigProblem, FactoryLockedRule } from "./protocol/generated/protocol";
import { formatCents } from "./factoryTeam";

/** The fields the editor shows, in order, with the words people use. */
const FIELDS: { field: string; label: string }[] = [
  { field: "maxAutonomyTier", label: "Autonomy ceiling" },
  { field: "maxAutoMergeRisk", label: "Highest risk merged without a person" },
  { field: "ciRequired", label: "CI" },
  { field: "crossFamilyVerification", label: "Cross-family verification" },
  { field: "maxBudgetUsdCents", label: "Budget per run" },
  { field: "maxBudgetTokens", label: "Tokens per run" },
  { field: "maxParallelTasks", label: "Parallel tasks" },
  { field: "allowedProviders", label: "Model providers" },
  { field: "evidenceRetentionDays", label: "Evidence kept" },
];

const LABELS: Record<string, string> = Object.fromEntries(FIELDS.map(({ field, label }) => [field, label]));

/** Who set a field, from the policy's provenance. */
const SOURCES: Record<string, string> = {
  platform: "Bridge default",
  lockedOrg: "your organization",
  team: "your team",
  repo: "this file",
  blueprint: "the Blueprint",
  agent: "the agent",
};

/** Evidence retention when no layer sets one (`DEFAULT_EVIDENCE_RETENTION_DAYS`). */
const DEFAULT_RETENTION_DAYS = 30;

/** Problems that mean "the organization does not allow this". */
export const LOCK_CODES = new Set(["tier_above_policy", "loosening"]);

export function fieldLabel(field: string): string {
  return LABELS[field] ?? field;
}

/** A policy value as text: `L2`, `$5.00`, `Required`. */
export function formatPolicyValue(field: string, value: unknown): string {
  // Requirements are left out of the policy while off, and retention while
  // at its default.
  if (field === "ciRequired" || field === "crossFamilyVerification") return value ? "Required" : "Not required";
  if (field === "evidenceRetentionDays") return `${typeof value === "number" ? value : DEFAULT_RETENTION_DAYS} days`;
  if (value === null || value === undefined) return field === "allowedProviders" ? "Any" : "No limit";
  if (field === "maxAutonomyTier" && typeof value === "string") return value.toUpperCase();
  if (field === "maxAutoMergeRisk" && typeof value === "string") return value[0].toUpperCase() + value.slice(1);
  if (field === "maxBudgetUsdCents" && typeof value === "number") return formatCents(value);
  if (field === "maxBudgetTokens" && typeof value === "number") return value.toLocaleString("en-US");
  if (Array.isArray(value)) return value.length ? value.join(", ") : "None";
  return String(value);
}

export interface PolicyRow {
  field: string;
  label: string;
  value: string;
  source: string;
  locked: boolean;
}

/** The effective policy as rows, each with who set it. Unknown shapes read as no rows. */
export function effectiveRows(effective: unknown, locked: FactoryLockedRule[]): PolicyRow[] {
  if (!effective || typeof effective !== "object") return [];
  const policy = effective as Record<string, unknown>;
  const provenance = (policy.provenance && typeof policy.provenance === "object" ? policy.provenance : {}) as Record<string, string>;
  const lockedFields = new Set(locked.map(rule => rule.field));
  return FIELDS.map(({ field, label }) => ({
    field,
    label,
    value: formatPolicyValue(field, policy[field]),
    source: SOURCES[provenance[field] ?? "platform"] ?? provenance[field],
    locked: lockedFields.has(field),
  }));
}

/** Where a problem is: `autonomy.default_tier, line 4`. */
export function problemPlace(problem: FactoryConfigProblem): string {
  const path = problem.path || "the file";
  return problem.line ? `${path}, line ${problem.line}` : path;
}

/** A problem's message without the `(line N)` the place already shows. */
export function problemMessage(problem: FactoryConfigProblem): string {
  return problem.message.replace(/\s*\(line \d+\)$/, "");
}
