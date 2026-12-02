// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommitRefusalReason, PushRefusalReason, OpenPullRequestRefusalReason } from "../protocol/generated/protocol";
import { bridgeApi } from "../api";
import { GitActions } from "./GitActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); });
const commitReasons: CommitRefusalReason[] = ["no_checkout", "turn_active", "detached_head", "nothing_to_commit", "empty_message", "path_outside_checkout", "identity_missing", "hook_failed", "timed_out", "worker_checkout", "repository_busy", "signing_failed"];
const pushReasons: PushRefusalReason[] = ["no_checkout", "turn_active", "detached_head", "no_remote", "ambiguous_remote", "default_branch", "approval_unknown", "approval_expired", "approval_wrong_session", "branch_changed", "head_moved", "remote_changed", "non_fast_forward", "auth_failed", "timed_out", "remote_unreachable", "worker_checkout", "multiple_push_urls", "mirror_remote", "default_branch_unknown", "remote_rejected", "hook_failed"];
const prReasons: OpenPullRequestRefusalReason[] = ["no_checkout", "detached_head", "empty_title", "title_too_long", "body_too_long", "no_remote", "ambiguous_remote", "auth_failed", "remote_unreachable", "timed_out", "default_branch_unknown", "base_missing", "head_is_base", "approval_unknown", "approval_expired", "approval_wrong_session", "title_changed", "body_changed", "base_changed", "draft_changed", "branch_changed", "head_moved", "worker_checkout", "invalid_title", "invalid_base", "invalid_head", "github_unavailable", "unsupported_remote", "remote_not_github", "repository_mismatch", "branch_not_on_remote", "remote_branch_not_at_head", "nothing_to_open", "remote_changed", "repository_changed", "already_open_into_another_base", "github_refused"];
function setup() {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  const click = async (label: string) => { const button = [...node.querySelectorAll("button")].find(item => item.textContent === label); expect(button, label).toBeTruthy(); await act(async () => button!.click()); };
  const fill = async (label: string, value: string) => { const field = node.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); }); };
  return { node, click, fill, mount: async () => act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={3} turnActive={false} onChanged={() => {}} />)) };
}

it("renders each commit refusal and hook output", async () => {
  const commit = vi.spyOn(bridgeApi, "commitSessionChanges");
  const view = setup(); await view.mount(); await view.click("Commit"); await view.fill("Commit message", "work");
  for (const reason of commitReasons) {
    commit.mockResolvedValueOnce({ status: "refused", reason, message: `commit ${reason}`, hookOutput: "hook output" });
    await view.click("Commit changes");
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain(`commit ${reason}`);
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain("hook output");
  }
});

it("renders each push refusal on preparation and execution", async () => {
  const prepare = vi.spyOn(bridgeApi, "preparePushSessionBranch");
  const push = vi.spyOn(bridgeApi, "pushSessionBranch");
  const view = setup(); await view.mount();
  for (const reason of pushReasons) {
    prepare.mockResolvedValueOnce({ status: "refused", reason, message: `prepare ${reason}` });
    await view.click("Push");
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain(`prepare ${reason}`);
    prepare.mockResolvedValueOnce({ status: "prepared", approvalId: "a", branch: "feat/x", remote: "origin", headSha: "abc", expiresAt: "tomorrow", statement: "statement" });
    push.mockResolvedValueOnce({ status: "refused", reason, message: `execute ${reason}`, detail: "detail", hookOutput: "hook output" });
    await view.click("Push"); await view.click("Confirm push");
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain(`execute ${reason}`);
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain("hook output");
    expect(view.node.textContent).not.toContain("Confirm push");
  }
});

it("renders each pull request refusal before and after approval", async () => {
  const prepare = vi.spyOn(bridgeApi, "prepareOpenPullRequest");
  const open = vi.spyOn(bridgeApi, "openPullRequest");
  const view = setup(); await view.mount(); await view.click("Open pull request"); await view.fill("Pull request title", "work");
  for (const reason of prReasons) {
    prepare.mockResolvedValueOnce({ status: "refused", reason, message: `prepare ${reason}`, detail: "detail" });
    await view.click("Prepare pull request");
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain(`prepare ${reason}`);
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain("detail");
    prepare.mockResolvedValueOnce({ status: "prepared", approvalId: "a", base: "main", head: "feat/x", headSha: "abc", repository: "o/r", draft: false, expiresAt: "tomorrow", statement: "statement" });
    open.mockResolvedValueOnce({ status: "refused", reason, message: `execute ${reason}`, detail: "detail" });
    await view.click("Prepare pull request"); await view.click("Confirm pull request");
    expect(view.node.querySelector('[role="alert"]')?.textContent).toContain(`execute ${reason}`);
    expect(view.node.textContent).not.toContain("Confirm pull request");
  }
});
