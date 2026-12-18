import type { GithubCheckConclusion, PullRequestCheck, SessionPullRequest } from "./protocol/generated/protocol";

export type ChatPrPhase = "merged" | "closed" | "conflicts" | "failing" | "running" | "passing" | "none";
export type ChatPrTone = "merged" | "closed" | "danger" | "warning" | "success" | "muted";

export type ChatPrStatus = {
  phase: ChatPrPhase;
  tone: ChatPrTone;
  headline: string;
  summary: string;
  live: boolean;
  terminal: boolean;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function chatPrStatus(pr: Pick<SessionPullRequest, "state" | "isDraft" | "checks"> & Partial<Pick<SessionPullRequest, "mergeability">>): ChatPrStatus {
  const { checks } = pr;
  const moving = checks.queued + checks.inProgress;
  if (pr.state === "merged") {
    return { phase: "merged", tone: "merged", headline: "Merged", summary: "Merged", live: false, terminal: true };
  }
  if (pr.state === "closed") {
    return { phase: "closed", tone: "closed", headline: "Closed without merging", summary: "Closed", live: false, terminal: true };
  }
  const draft = pr.isDraft ? "Draft · " : "";
  if (pr.mergeability === "conflicting") {
    const tail = checks.failed > 0 ? ` · ${plural(checks.failed, "check")} failing` : "";
    return { phase: "conflicts", tone: "danger", headline: `Merge conflicts${tail}`, summary: `${draft}Merge conflicts`, live: moving > 0, terminal: false };
  }
  if (checks.failed > 0) {
    const headline = moving > 0
      ? `${plural(checks.failed, "check")} failing · ${moving} still running`
      : `${plural(checks.failed, "check")} failing`;
    return { phase: "failing", tone: "danger", headline, summary: `${draft}${plural(checks.failed, "check")} failing`, live: moving > 0, terminal: false };
  }
  if (moving > 0) {
    const settled = checks.total - moving;
    const headline = checks.inProgress === 0
      ? `${plural(checks.queued, "check")} queued`
      : `Checks running · ${settled} of ${checks.total} done`;
    return { phase: "running", tone: "warning", headline, summary: `${draft}CI running ${settled}/${checks.total}`, live: true, terminal: false };
  }
  if (checks.passed > 0) {
    return { phase: "passing", tone: "success", headline: checks.passed === checks.total ? "All checks passed" : `${checks.passed} of ${checks.total} checks passed`, summary: `${draft}Checks passed`, live: false, terminal: false };
  }
  if (checks.total > 0) {
    return { phase: "none", tone: "muted", headline: `${plural(checks.total, "check")} skipped or cancelled`, summary: `${draft}No checks passed`, live: false, terminal: false };
  }
  return { phase: "none", tone: "muted", headline: "No checks reported", summary: `${draft}No checks`, live: false, terminal: false };
}

export type CheckTone = "failed" | "running" | "queued" | "passed" | "skipped";

const FAILED: ReadonlyArray<GithubCheckConclusion> = ["failure", "timedOut", "startupFailure", "actionRequired"];

export function checkTone(check: Pick<PullRequestCheck, "status" | "conclusion">): CheckTone {
  if (check.status === "queued") return "queued";
  if (check.status === "inProgress") return "running";
  if (check.conclusion && FAILED.includes(check.conclusion)) return "failed";
  if (check.conclusion === "success") return "passed";
  if (!check.conclusion) return "queued";
  return "skipped";
}

const TONE_ORDER: Record<CheckTone, number> = { failed: 0, running: 1, queued: 2, passed: 3, skipped: 4 };

export function orderChecks<T extends Pick<PullRequestCheck, "status" | "conclusion" | "name">>(checks: readonly T[]): T[] {
  return checks
    .map((check, index) => ({ check, index }))
    .sort((a, b) => TONE_ORDER[checkTone(a.check)] - TONE_ORDER[checkTone(b.check)] || a.index - b.index)
    .map(({ check }) => check);
}

export function freshness(fetchedAt: string | null | undefined, now: number): string {
  if (!fetchedAt) return "never refreshed";
  const at = Date.parse(fetchedAt);
  if (Number.isNaN(at)) return "never refreshed";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export const chatPrKey = (pr: Pick<SessionPullRequest, "url" | "number">) => `${pr.url}#${pr.number}`;

export function announcement(previous: ChatPrPhase | undefined, pr: SessionPullRequest): string | null {
  const next = chatPrStatus(pr);
  if (previous === undefined || previous === next.phase) return null;
  return `Pull request #${pr.number}: ${next.headline}.`;
}

export function refreshInterval(prs: readonly SessionPullRequest[]): number | null {
  if (prs.length === 0) return null;
  const statuses = prs.map(chatPrStatus);
  if (statuses.every(status => status.terminal)) return null;
  if (prs.some(pr => pr.stale)) return 30_000;
  return statuses.some(status => status.live) ? 20_000 : 90_000;
}

export function eventTouches(prs: readonly SessionPullRequest[], number: number): boolean {
  return prs.some(pr => pr.number === number);
}
