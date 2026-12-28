// Whether a chat's branch is on its remote at the same commit: what a pull
// request needs before it can open.

import type { BaseBranchDivergence } from "./protocol/generated/protocol";

/** A local tracking ref is evidence, not a live remote check. */
export function remoteBranchReady(value: BaseBranchDivergence, branch: string | null | undefined): boolean | undefined {
  if (!branch || value.branch !== branch || value.unavailableReason || !value.head || !value.baseCommit || !value.baseRef) return undefined;
  if (value.baseRef.startsWith("refs/") && !value.baseRef.startsWith("refs/remotes/")) return undefined;
  const ref = value.baseRef.startsWith("refs/remotes/") ? value.baseRef.slice("refs/remotes/".length) : value.baseRef;
  // A different default ref is not evidence, even at the same commit.
  const separator = ref.indexOf("/");
  if (separator <= 0 || ref.slice(separator + 1) !== branch) return undefined;
  return value.head === value.baseCommit;
}
