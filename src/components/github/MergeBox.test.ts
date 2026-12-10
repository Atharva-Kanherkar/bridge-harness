import { describe, expect, it } from "vitest";
import type { GithubMergeConfigResult, PullRequestSummary } from "@/protocol/generated/protocol";
import { initialMergeState, mayBypassRules, mergeReducer, refusedByBranchRules, type MergeState } from "./MergeBox";

const summary: PullRequestSummary = {
  number: 7, title: "Ship it", state: "open", isDraft: false,
  author: { login: "atharva" }, headBranch: "feat/ship", reviewDecision: "reviewRequired",
  mergeability: "mergeable", mergeStateStatus: "BLOCKED",
  checks: { total: 0, queued: 0, inProgress: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 },
  url: "https://example.test/pr/7",
};
const admin: GithubMergeConfigResult = { strategies: { merge: true, squash: true, rebase: true }, defaultStrategy: "squash", viewerCanBypass: true };

const checked = (): MergeState => mergeReducer(
  mergeReducer(initialMergeState(summary), { type: "open", subject: "Ship it (#7)" }),
  { type: "admin", value: true },
);

describe("merge reducer admin bypass", () => {
  it("starts unchecked and clears on collapse, reset and the next open", () => {
    expect(initialMergeState(summary).admin).toBe(false);
    expect(checked().admin).toBe(true);
    expect(mergeReducer(checked(), { type: "collapse" }).admin).toBe(false);
    expect(mergeReducer(checked(), { type: "reset", summary }).admin).toBe(false);
    const reopened = mergeReducer(mergeReducer(checked(), { type: "collapse" }), { type: "open", subject: "Ship it (#7)" });
    expect(reopened.admin).toBe(false);
  });

  it("keeps the choice through a strategy switch and a refusal", () => {
    expect(mergeReducer(checked(), { type: "pick", strategy: "rebase", subject: "" }).admin).toBe(true);
    const failed = mergeReducer(mergeReducer(checked(), { type: "merging", admin: true }), { type: "fail", message: "no", refusedByRules: false });
    expect(failed.phase).toBe("failed");
    expect(failed.admin).toBe(true);
  });

  it("records what the write carried, and cannot change it mid-flight", () => {
    const merging = mergeReducer(checked(), { type: "merging", admin: false });
    expect(merging.admin).toBe(false);
    expect(mergeReducer(merging, { type: "admin", value: true }).admin).toBe(false);
  });

  it("opening from the strategy menu starts unchecked", () => {
    const picked = mergeReducer({ ...initialMergeState(summary), admin: true }, { type: "pick", strategy: "merge", subject: "" });
    expect(picked.admin).toBe(false);
  });
});

describe("mayBypassRules", () => {
  const idle = initialMergeState(summary);
  it("needs admin rights and a pull request the rules hold back", () => {
    expect(mayBypassRules(summary, admin, idle)).toBe(true);
    expect(mayBypassRules(summary, { ...admin, viewerCanBypass: false }, idle)).toBe(false);
    expect(mayBypassRules(summary, { ...admin, viewerCanBypass: undefined }, idle)).toBe(false);
    expect(mayBypassRules(summary, undefined, idle)).toBe(false);
    for (const clear of ["CLEAN", "HAS_HOOKS", "UNSTABLE", "clean"]) {
      expect(mayBypassRules({ ...summary, mergeStateStatus: clear }, admin, idle), clear).toBe(false);
    }
    expect(mayBypassRules({ ...summary, mergeStateStatus: "BEHIND" }, admin, idle)).toBe(true);
  });

  it("is never offered on a draft or a conflict", () => {
    expect(mayBypassRules({ ...summary, isDraft: true }, admin, idle)).toBe(false);
    expect(mayBypassRules({ ...summary, mergeability: "conflicting", mergeStateStatus: "DIRTY" }, admin, idle)).toBe(false);
  });

  it("follows a refusal for branch rules on an otherwise clean pull request", () => {
    const clean = { ...summary, mergeStateStatus: "CLEAN" };
    const refused = mergeReducer(mergeReducer(idle, { type: "open", subject: "" }), { type: "fail", message: "x", refusedByRules: true });
    expect(mayBypassRules(clean, admin, refused)).toBe(true);
    expect(mayBypassRules(clean, admin, mergeReducer(refused, { type: "collapse" }))).toBe(false);
  });
});

describe("refusedByBranchRules", () => {
  it("recognises the refusals an admin merge may bypass", () => {
    for (const message of [
      "GraphQL: Branch protections: at least 1 approving review is required (mergePullRequest)",
      "X Pull request #7 is not mergeable: the base branch policy prohibits the merge.\nTo use administrator privileges to immediately merge the pull request, add the `--admin` flag.",
      'Required status check "build" is expected.',
      "GraphQL: Repository rule violations found (mergePullRequest)",
      "Changes must be made through a pull request. Protected branch update failed.",
    ]) expect(refusedByBranchRules(message), message).toBe(true);
  });

  it("leaves conflicts, auth and network failures alone", () => {
    for (const message of [
      "GraphQL: Pull Request is not mergeable (mergePullRequest)",
      "HTTP 401: Bad credentials (https://api.github.com/graphql)",
      "dial tcp: lookup api.github.com: no such host",
      "Declined: merge PR #7 (squash, bypassing rules)",
    ]) expect(refusedByBranchRules(message), message).toBe(false);
  });
});
