// The Factory inbox and analytics, as the screens show them: inbox groups in
// their order, snooze choices, and the numbers in words. Pure, so the views
// stay thin and these are tested on their own.
import type { AnalyticsGetResult, FactoryDecision, FactoryInboxCard, FactoryInboxGroup } from "./protocol/generated/protocol";
import { VERIFICATION_DIMENSIONS } from "./factoryCockpit";

/** The inbox's groups, most urgent first. */
export const INBOX_GROUPS: { group: FactoryInboxGroup; label: string; empty: string }[] = [
  { group: "needsApproval", label: "Needs approval", empty: "Nothing waiting for a sign-off." },
  { group: "blocked", label: "Blocked", empty: "No run is held." },
  { group: "readyToMerge", label: "Ready to merge", empty: "No attested pull request is waiting." },
  { group: "snoozed", label: "Snoozed", empty: "Nothing snoozed." },
];

export function groupCards(cards: FactoryInboxCard[]): Record<FactoryInboxGroup, FactoryInboxCard[]> {
  const grouped: Record<FactoryInboxGroup, FactoryInboxCard[]> = { needsApproval: [], blocked: [], readyToMerge: [], snoozed: [] };
  for (const card of cards) grouped[card.group].push(card);
  return grouped;
}

/** Snooze choices, like an email client's: an hour, a few hours, a day. */
export const SNOOZE_CHOICES: { label: string; hours: number }[] = [
  { label: "1 hour", hours: 1 },
  { label: "4 hours", hours: 4 },
  { label: "1 day", hours: 24 },
];

export function snoozeUntil(hours: number, now: Date): string {
  return new Date(now.getTime() + hours * 3_600_000).toISOString();
}

/** A stable key for a card, whatever it holds. */
export function cardKey(card: FactoryInboxCard): string {
  return card.decision?.id ?? card.blueprintRevisionId ?? `${card.group}:${card.taskId ?? card.runId}`;
}

/** What a card asks, in one line. */
export function cardQuestion(card: FactoryInboxCard): string {
  if (card.decision) return card.decision.question;
  if (card.blueprintRevisionId) return "The Blueprint is waiting for approval.";
  return card.prNumber ? `Pull request #${card.prNumber} is attested and ready to merge.` : "The pull request is attested and ready to merge.";
}

/** The badges a decision wears: escalation, role, CODEOWNERS teams. */
export function decisionBadges(decision: FactoryDecision): { label: string; tone: "warning" | "muted" }[] {
  const badges: { label: string; tone: "warning" | "muted" }[] = [];
  if (decision.escalatedAt) badges.push({ label: "Escalated", tone: "warning" });
  if (decision.requiredRole) badges.push({ label: `Needs ${decision.requiredRole}`, tone: "muted" });
  for (const owner of decision.codeowners ?? []) badges.push({ label: owner, tone: "muted" });
  return badges;
}

/** `waiting 5m`, `waiting 3h`, `waiting 2d`. */
export function waitingFor(since: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / 60_000));
  if (minutes < 60) return `waiting ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `waiting ${hours}h`;
  return `waiting ${Math.floor(hours / 24)}d`;
}

/** When a snoozed card comes back, in the reader's clock. */
export function backAt(until: string, now: Date): string {
  const at = new Date(until);
  const sameDay = at.toDateString() === now.toDateString();
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return sameDay ? `Back at ${time}` : `Back ${at.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

// ---------------------------------------------------------------------------
// Analytics

export const ANALYTICS_WINDOWS = [7, 30, 90] as const;
export type AnalyticsWindow = (typeof ANALYTICS_WINDOWS)[number];

export function windowSince(days: AnalyticsWindow, now: Date): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** `$12.34` from whole cents. */
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** `67%`, or a dash when there is nothing to divide. */
export function formatRate(rate: number | null | undefined): string {
  return rate === null || rate === undefined ? "—" : `${Math.round(rate * 100)}%`;
}

/** `45m`, `4h 0m`, `2d 3h`, or a dash. */
export function formatSpan(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "—";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatAttempts(attempts: number | null | undefined): string {
  return attempts === null || attempts === undefined ? "—" : attempts.toFixed(1);
}

export interface StatTile {
  label: string;
  value: string;
  detail: string;
}

export function statTiles(result: AnalyticsGetResult): StatTile[] {
  const prs = result.pullRequests === 1 ? "1 pull request" : `${result.pullRequests} pull requests`;
  return [
    { label: "Cost per PR", value: result.costPerPrCents === null || result.costPerPrCents === undefined ? "—" : formatCents(result.costPerPrCents), detail: `${formatCents(result.costCents)} over ${prs}` },
    { label: "First-pass rate", value: formatRate(result.firstPassRate), detail: "Verified tasks attested on their first commit" },
    { label: "Holdout catch rate", value: formatRate(result.holdoutCatchRate), detail: "Commits a holdout failed while every gate passed" },
    { label: "Time to attested PR", value: formatSpan(result.meanSecondsToAttested), detail: "Mean, from Blueprint approval" },
    { label: "Attempts", value: formatAttempts(result.averageAttempts), detail: "Mean per started task" },
  ];
}

/** Failures per dimension, labelled, in the verifier's order. */
export function dimensionFailures(result: AnalyticsGetResult): { label: string; failures: number }[] {
  const counts = new Map(result.failuresByDimension.map(row => [row.dimension, row.failures]));
  return VERIFICATION_DIMENSIONS.map(({ dimension, label }) => ({ label, failures: counts.get(dimension) ?? 0 }));
}

/** A bar's share of the largest value, in percent; never zero-width when the value is not zero. */
export function barPercent(value: number, largest: number): number {
  if (largest <= 0 || value <= 0) return 0;
  return Math.max(2, Math.round((value / largest) * 100));
}
