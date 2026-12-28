// The one-step actions on a pull request that need no words from the person:
// mark it ready, re-run its failed checks, close it, reopen it. Each says what
// it will do before it runs. The desktop GitHub pane and the phone's pull
// request rows both offer them.

import type { GithubAction, GithubCheckConclusion, PullRequestCheck } from "../../protocol/generated/protocol";

export type PullRequestActionId = "ready" | "rerun" | "close" | "reopen";

export type PullRequestAction = {
  id: PullRequestActionId;
  label: string;
  title: string;
  consequence: string;
  /** The `gh` command it runs, for the confirm step. */
  command: string;
  confirmLabel: string;
  destructive: boolean;
  action: GithubAction;
};

const RERUNNABLE: ReadonlyArray<GithubCheckConclusion> = ["failure", "timedOut", "startupFailure"];

/** A failed check GitHub can queue again. */
export function rerunnable(checks: readonly Pick<PullRequestCheck, "conclusion">[]): boolean {
  return checks.some(check => check.conclusion != null && RERUNNABLE.includes(check.conclusion));
}

export function pullRequestAction(id: PullRequestActionId, number: number, repo: string): PullRequestAction {
  switch (id) {
    case "ready":
      return {
        id, label: "Ready for review", title: `Mark #${number} ready for review`,
        consequence: "Reviewers are notified that the pull request is ready.",
        command: `gh pr ready ${number} -R ${repo}`, confirmLabel: "Ready for review", destructive: false,
        action: { kind: "ready", number },
      };
    case "rerun":
      return {
        id, label: "Re-run failed", title: `Re-run failed checks on #${number}`,
        consequence: "The failed runs are queued again.",
        command: `gh run rerun <failed runs of #${number}> -R ${repo}`, confirmLabel: "Re-run failed", destructive: false,
        action: { kind: "rerun", number },
      };
    case "close":
      return {
        id, label: "Close", title: `Close #${number} without merging`,
        consequence: "The branch stays on GitHub. You can reopen it from this pane.",
        command: `gh pr close ${number} -R ${repo}`, confirmLabel: "Close pull request", destructive: true,
        action: { kind: "setState", target: "pullRequest", number, operation: "close" },
      };
    case "reopen":
      return {
        id, label: "Reopen", title: `Reopen #${number}`,
        consequence: "The pull request is open again for review and comments.",
        command: `gh pr reopen ${number} -R ${repo}`, confirmLabel: "Reopen", destructive: false,
        action: { kind: "setState", target: "pullRequest", number, operation: "reopen" },
      };
  }
}

/** The actions a pull request in this state offers, in the pane's order. */
export function offeredPullRequestActions(pr: { number: number; state: string; isDraft: boolean; checks: readonly Pick<PullRequestCheck, "conclusion">[] }, repo: string): PullRequestAction[] {
  if (pr.state === "closed") return [pullRequestAction("reopen", pr.number, repo)];
  if (pr.state !== "open") return [];
  const ids: PullRequestActionId[] = [];
  if (pr.isDraft) ids.push("ready");
  if (rerunnable(pr.checks)) ids.push("rerun");
  ids.push("close");
  return ids.map(id => pullRequestAction(id, pr.number, repo));
}
