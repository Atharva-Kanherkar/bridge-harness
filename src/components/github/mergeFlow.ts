// The merge flow, apart from the merge box that draws it: the steps from idle
// to merged, the strategy labels, and when an admin may bypass the branch
// rules. The desktop merge box and the phone's pull request screen both run it.

import type { GithubMergeConfigResult, MergeStrategy, PullRequestSummary } from "../../protocol/generated/protocol";

export type MergePhase = "idle" | "confirming" | "merging" | "merged" | "failed";

export type MergeState = {
  phase: MergePhase;
  strategy: MergeStrategy;
  subject: string;
  deleteBranch: boolean;
  /** Merge with admin rights, bypassing branch rules. Unchecked on every open. */
  admin: boolean;
  /** The refusal reason, verbatim from `gh`. */
  message?: string;
  /** GitHub refused the last attempt for its branch rules, which an admin may bypass. */
  refusedByRules?: boolean;
  /** The landing choreography plays once, on a real `executed: true`. */
  celebrate: boolean;
  /** False when the PR was already merged on load: the strategy is unknown. */
  strategyKnown?: boolean;
};

export type MergeEvent =
  | { type: "reset"; summary?: PullRequestSummary }
  | { type: "config"; strategy: MergeStrategy }
  | { type: "open"; subject: string }
  | { type: "pick"; strategy: MergeStrategy; subject: string }
  | { type: "collapse" }
  | { type: "subject"; subject: string }
  | { type: "deleteBranch"; value: boolean }
  | { type: "admin"; value: boolean }
  /** `admin` is what the write actually carries, so the receipt never claims a bypass that was not sent. */
  | { type: "merging"; admin?: boolean }
  | { type: "succeed" }
  | { type: "fail"; message: string; refusedByRules?: boolean };

/** The default commit subject for a strategy, as `gh` would write it. */
export function defaultMergeSubject(summary: PullRequestSummary, strategy: MergeStrategy): string {
  return strategy === "merge"
    ? `Merge pull request #${summary.number} from ${summary.headBranch}`
    : `${summary.title} (#${summary.number})`;
}

export function mergeReducer(state: MergeState, event: MergeEvent): MergeState {
  switch (event.type) {
    case "reset":
      return initialMergeState(event.summary);
    case "config":
      if (state.phase !== "idle" || state.strategy === event.strategy) return state;
      // The repo default arrives late; a re-open recomputes the subject.
      return { ...state, strategy: event.strategy };
    case "open":
      return state.phase === "idle"
        ? { ...state, phase: "confirming", subject: event.subject, message: undefined, admin: false, refusedByRules: false }
        : state;
    case "pick":
      // A merge in flight or done is not reopened by a stale menu.
      if (state.phase === "merging" || state.phase === "merged") return state;
      // Opening from idle starts unchecked; switching strategy in the open
      // confirm keeps what the person already chose.
      return {
        ...state,
        phase: "confirming",
        strategy: event.strategy,
        subject: event.subject,
        message: undefined,
        ...(state.phase === "idle" ? { admin: false, refusedByRules: false } : {}),
      };
    case "collapse":
      return state.phase === "merging" ? state : { ...state, phase: "idle", message: undefined, celebrate: false, admin: false, refusedByRules: false };
    case "subject":
      return { ...state, subject: event.subject };
    case "deleteBranch":
      return { ...state, deleteBranch: event.value };
    case "admin":
      return state.phase === "merging" || state.phase === "merged" ? state : { ...state, admin: event.value };
    case "merging":
      return { ...state, phase: "merging", message: undefined, admin: event.admin ?? state.admin };
    case "succeed":
      return { ...state, phase: "merged", celebrate: true, message: undefined };
    case "fail":
      return { ...state, phase: "failed", message: event.message, celebrate: false, refusedByRules: event.refusedByRules ?? false };
  }
}

/** A detail that already reports merged renders the receipt, never a replay. */
export function initialMergeState(summary?: PullRequestSummary): MergeState {
  if (summary?.state === "merged") {
    return { phase: "merged", strategy: "squash", subject: "", deleteBranch: false, admin: false, celebrate: false, strategyKnown: false };
  }
  return { phase: "idle", strategy: "squash", subject: "", deleteBranch: false, admin: false, celebrate: false };
}

/** A `gh pr merge` refusal that came from the repository's branch rules
 *  (protection, required reviews or checks, rulesets, the merge queue), the
 *  kind an admin merge may bypass. Conflicts and auth failures are not. */
export function refusedByBranchRules(message: string): boolean {
  return /branch protection|protected branch|base branch policy|required status check|approving review|review is required|repository rule|rule violation|merge queue|--admin/i.test(message);
}

/** GitHub merge states where nothing stands in the way. */
const CLEAR_MERGE_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

/** Whether the confirm step offers the admin bypass: the viewer administers
 *  the repository and the branch rules hold this pull request back (or just
 *  refused it). Bypass never fixes a draft or a conflict, so neither offers it. */
export function mayBypassRules(summary: PullRequestSummary, config: GithubMergeConfigResult | undefined, state: MergeState): boolean {
  if (config?.viewerCanBypass !== true || summary.isDraft || summary.mergeability === "conflicting") return false;
  return !CLEAR_MERGE_STATES.has(summary.mergeStateStatus.toUpperCase()) || state.refusedByRules === true;
}

export const MERGE_BUTTON_LABEL: Record<MergeStrategy, string> = {
  merge: "Create a merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
};

/** The confirm button once the admin bypass is checked, as GitHub words it. */
export const BYPASS_BUTTON_LABEL: Record<MergeStrategy, string> = {
  merge: "Bypass rules and merge",
  squash: "Bypass rules and squash",
  rebase: "Bypass rules and rebase",
};
