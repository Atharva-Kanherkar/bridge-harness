// What a commit, push or pull request from a chat says when it lands or is
// refused. A prepared approval is used once: a refusal after it asks the
// person to prepare and confirm again. The desktop Git actions and the
// phone's Changes screen both read these words.

import type {
  CommitSessionChangesResult,
  GithubOpenPullRequestResult,
  GithubPrepareOpenPullRequestResult,
  PreparePushSessionBranchResult,
  PushSessionBranchResult,
} from "./protocol/generated/protocol";

export type GitOutcome = { ok: true; text: string } | { ok: false; text: string };

/** A prepared write, waiting for the person to confirm its statement. */
export type GitApproval = { id: string; statement: string; base?: string };

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n");

export function commitOutcome(response: CommitSessionChangesResult): GitOutcome {
  if (response.status === "refused") return { ok: false, text: lines(response.message, response.hookOutput) };
  return { ok: true, text: `Committed ${response.sha.slice(0, 7)} · ${response.filesChanged} ${response.filesChanged === 1 ? "file" : "files"}, +${response.insertions} −${response.deletions}` };
}

/** A prepared push or pull request, or why the Mac refused to prepare it.
 *  `remoteGone` is a pull request refused because the branch is not pushed. */
export function prepareOutcome(response: PreparePushSessionBranchResult | GithubPrepareOpenPullRequestResult): { approval: GitApproval } | { error: string; remoteGone: boolean } {
  if (response.status === "refused") {
    return {
      error: lines(response.message, "detail" in response ? response.detail : undefined),
      remoteGone: response.reason === "remote_branch_not_at_head" || response.reason === "branch_not_on_remote",
    };
  }
  return { approval: { id: response.approvalId, statement: response.statement, base: "base" in response ? response.base : undefined } };
}

export function pushOutcome(response: PushSessionBranchResult): GitOutcome {
  if (response.status === "refused") return { ok: false, text: lines(response.message, response.detail, response.hookOutput, "Prepare and confirm again.") };
  return { ok: true, text: `Pushed ${response.branch} to ${response.remote}` };
}

export function openPullRequestOutcome(response: GithubOpenPullRequestResult): GitOutcome {
  if (response.status === "refused") return { ok: false, text: lines(response.message, response.detail, "Prepare and confirm again.") };
  if (response.status === "created" || response.status === "existing") {
    return { ok: true, text: lines(`Pull request #${response.pullRequest.number} ${response.status === "existing" ? "linked" : "opened"}`, response.status === "created" ? response.notice : undefined) };
  }
  return { ok: true, text: response.notice };
}

/** The line under the buttons: why one is off, if one is. */
export function gitActionsHint({ turnActive, dirtyFiles, onlyPullRequest = false }: { turnActive: boolean; dirtyFiles?: number | null | undefined; onlyPullRequest?: boolean | undefined }): string | null {
  if (turnActive) return "A turn is running";
  if (!onlyPullRequest && dirtyFiles === 0) return "Nothing to commit";
  return null;
}

export function commitScope(dirtyFiles: number | null | undefined, branch: string | null | undefined): string {
  return `Commits all ${dirtyFiles} uncommitted files on ${branch}, including any this chat did not make.`;
}
