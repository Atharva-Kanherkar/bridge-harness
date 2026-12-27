import type { UsageTotals } from "./api";

/**
 * Formatting shared by the agent usage screens (#1428, #1429, #1430). A
 * figure nobody sent reads "Not measured", never a made-up zero.
 */

export const NOT_MEASURED = "Not measured";

/** Every token field added up, or null when no field was reported. */
export function tokenTotal(totals: UsageTotals): number | null {
  const reported = Object.values(totals.tokens).filter((value): value is number => value !== null);
  return reported.length === 0 ? null : reported.reduce((sum, value) => sum + value, 0);
}

const SHORT_TOKENS = new Intl.NumberFormat("en-US", { notation: "compact", minimumSignificantDigits: 3, maximumSignificantDigits: 3 });

/**
 * A token count to read at a glance: exact under a million, then three digits
 * and a unit ("1.33B"). `exactTokens` is the whole number, for a hover and an export.
 */
export function formatTokens(value: number | null): string {
  if (value === null) return NOT_MEASURED;
  return value < 1_000_000 ? value.toLocaleString("en-US") : SHORT_TOKENS.format(value);
}

export const exactTokens = (value: number | null): string => (value === null ? NOT_MEASURED : value.toLocaleString("en-US"));

export function formatCost(microusd: number | null): string {
  if (microusd === null) return NOT_MEASURED;
  return `$${(microusd / 1_000_000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const formatCount = (value: number) => value.toLocaleString("en-US");

export function formatPercent(value: number | null): string {
  return value === null ? NOT_MEASURED : `${Math.round(value)}%`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return NOT_MEASURED;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function formatAccount(
  row: { harness: string | null; account_id?: string | null; account_label?: string | null; account_email?: string | null },
  labelUnattributed = false,
): string {
  const harness = row.harness === null ? "Unknown harness" : harnessName(row.harness);
  const slot = row.account_label ?? (row.account_id === "default" ? "Your own login" : (row.account_id ?? null));
  const email = row.account_email ?? null;
  if (slot && email) return `${harness} · ${slot} (${email})`;
  if (slot) return `${harness} · ${slot}`;
  if (email) return `${harness} · ${email}`;
  return labelUnattributed ? `${harness} · Unattributed` : harness;
}

const HARNESS_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  antigravity: "Antigravity",
  pi: "Pi",
  grok: "Grok",
  gemini: "Gemini",
};

export const harnessName = (harness: string | null) => (harness === null ? "Unknown" : (HARNESS_NAMES[harness] ?? harness));

/** Each harness's chart color, as whole class names so Tailwind sees them. */
const HARNESS_FILL: Record<string, string> = {
  claude: "fill-chart-claude",
  codex: "fill-chart-codex",
  opencode: "fill-chart-opencode",
  cursor: "fill-chart-cursor",
  antigravity: "fill-chart-antigravity",
};
const HARNESS_SWATCH: Record<string, string> = {
  claude: "bg-chart-claude",
  codex: "bg-chart-codex",
  opencode: "bg-chart-opencode",
  cursor: "bg-chart-cursor",
  antigravity: "bg-chart-antigravity",
};
export const fillOf = (harness: string | null) => HARNESS_FILL[harness ?? ""] ?? "fill-muted-foreground";
export const swatchOf = (harness: string | null) => HARNESS_SWATCH[harness ?? ""] ?? "bg-muted-foreground";

export const RANGES = [7, 30, 90] as const;
export type Range = (typeof RANGES)[number];

const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The `days` UTC days ending today. */
export function rangeOf(days: Range, now: number): { from: string; to: string } {
  return { from: dayOf(now - (days - 1) * DAY_MS), to: dayOf(now) };
}

/** Every day from `from` to `to`, oldest first. */
export function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = Date.parse(`${from}T00:00:00.000Z`); ms <= Date.parse(`${to}T00:00:00.000Z`); ms += DAY_MS) out.push(dayOf(ms));
  return out;
}

/** Sort labels ascending with null placed last regardless of locale collation. */
export const compareNullable = (left: string | null, right: string | null): number =>
  left === right ? 0 : left === null ? 1 : right === null ? -1 : left.localeCompare(right);
