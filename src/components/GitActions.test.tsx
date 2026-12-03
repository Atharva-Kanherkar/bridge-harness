// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { GitActions } from "./GitActions";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); });

it("shows the host statement before sending a push and never reuses a refused approval", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  const prepare = vi.spyOn(bridgeApi, "preparePushSessionBranch").mockResolvedValue({ status: "prepared", approvalId: "one", branch: "feat/x", remote: "origin", headSha: "abc", expiresAt: "tomorrow", statement: "Push feat/x to origin at abc" });
  const push = vi.spyOn(bridgeApi, "pushSessionBranch").mockResolvedValue({ status: "refused", reason: "approval_expired", message: "Approval expired" });
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={1} turnActive={false} onChanged={() => {}} />));
  const click = async (text: string) => { const button = Array.from(node.querySelectorAll("button")).find(b => b.textContent === text); expect(button).toBeTruthy(); await act(async () => button!.click()); };
  await click("Push");
  expect(push).not.toHaveBeenCalled();
  expect(node.textContent).toContain("Push feat/x to origin at abc");
  await click("Confirm push");
  expect(push).toHaveBeenCalledTimes(1);
  expect(node.textContent).toContain("Approval expired");
  expect(node.textContent).not.toContain("Confirm push");
  expect(prepare).toHaveBeenCalledTimes(1);
});

it("disables opening a pull request after an unpushed commit", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={0} turnActive={false} remoteReady={false} onChanged={() => {}} />));
  const open = [...node.querySelectorAll("button")].find(b => b.textContent === "Open pull request");
  expect(open?.disabled).toBe(true);
  expect(node.textContent).toContain("Push first");
});

it("commits every file, reports the diffstat, and invalidates remote evidence", async () => {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  const commit = vi.spyOn(bridgeApi, "commitSessionChanges").mockResolvedValue({ status: "committed", sha: "abcdef123", branch: "feat/x", filesChanged: 3, insertions: 10, deletions: 2 });
  const refresh = vi.fn(); const remote = vi.fn();
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={3} turnActive={false} onChanged={refresh} onRemoteChange={remote} />));
  await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Commit")!.click());
  expect(node.textContent).toContain("all 3 uncommitted files");
  const field = node.querySelector<HTMLInputElement>('input[aria-label="Commit message"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "feat: work"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Commit changes")!.click());
  expect(commit).toHaveBeenCalledWith("chat", "feat: work");
  expect(node.textContent).toContain("Committed abcdef1 · 3 files, +10 −2");
  expect(refresh).toHaveBeenCalledOnce();
  expect(remote).toHaveBeenCalledWith(false);
  await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Commit")!.click());
  expect(node.querySelector<HTMLInputElement>('input[aria-label="Commit message"]')!.value).toBe("");
});

it("prepares a pull request before confirmation and uses the host's base", async () => {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  const prepare = vi.spyOn(bridgeApi, "prepareOpenPullRequest").mockResolvedValue({ status: "prepared", approvalId: "pr-token", statement: "Host: feat/x into trunk", base: "trunk", head: "feat/x", headSha: "abc", draft: false, repository: "owner/repo", expiresAt: "tomorrow" });
  const open = vi.spyOn(bridgeApi, "openPullRequest").mockResolvedValue({ status: "refused", reason: "approval_expired", message: "Expired PR approval" });
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={0} turnActive={false} remoteReady onChanged={() => {}} />));
  const click = async (text: string) => act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === text)!.click());
  await click("Open pull request");
  const field = node.querySelector<HTMLInputElement>('input[aria-label="Pull request title"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "My change"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("Prepare pull request");
  expect(prepare).toHaveBeenCalledWith("chat", "My change", "", false, undefined);
  expect(open).not.toHaveBeenCalled();
  expect(node.textContent).toContain("Host: feat/x into trunk");
  await click("Confirm pull request");
  expect(open).toHaveBeenCalledWith("chat", "pr-token", "My change", "", false, "trunk");
  expect(node.textContent).toContain("Expired PR approval");
  expect(node.textContent).not.toContain("Confirm pull request");
});

it("ignores a second push while preparing and renders the host refusal", async () => {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  let resolve!: (value: Awaited<ReturnType<typeof bridgeApi.preparePushSessionBranch>>) => void;
  const prepare = vi.spyOn(bridgeApi, "preparePushSessionBranch").mockReturnValue(new Promise(r => { resolve = r; }));
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={1} turnActive={false} onChanged={() => {}} />));
  const push = [...node.querySelectorAll("button")].find(b => b.textContent === "Push")!;
  await act(async () => { push.click(); push.click(); });
  expect(prepare).toHaveBeenCalledOnce();
  expect(node.textContent).not.toContain("Confirm push");
  await act(async () => resolve({ status: "refused", reason: "no_remote", message: "No remote configured" }));
  expect(node.textContent).toContain("No remote configured");
  expect(node.textContent).not.toContain("Confirm push");
});

it("refreshes after a confirmed push and records remote readiness", async () => {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  vi.spyOn(bridgeApi, "preparePushSessionBranch").mockResolvedValue({ status: "prepared", approvalId: "token", statement: "Push to origin", branch: "feat/x", remote: "origin", headSha: "abc", expiresAt: "tomorrow" });
  const push = vi.spyOn(bridgeApi, "pushSessionBranch").mockResolvedValue({ status: "pushed", branch: "feat/x", remote: "origin", headSha: "abc", setUpstream: true, upToDate: false });
  const refresh = vi.fn(); const remote = vi.fn();
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={0} turnActive={false} onChanged={refresh} onRemoteChange={remote} />));
  await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Push")!.click());
  await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Confirm push")!.click());
  expect(push).toHaveBeenCalledWith("chat", "token");
  expect(refresh).toHaveBeenCalledOnce();
  expect(remote).toHaveBeenCalledWith(true);
  expect(node.textContent).toContain("Pushed feat/x to origin");
});

it("preserves varied host refusal text as inert text", async () => {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  const prepare = vi.spyOn(bridgeApi, "preparePushSessionBranch");
  await act(async () => root.render(<GitActions sessionId="chat" branch="feat/x" dirtyFiles={1} turnActive={false} onChanged={() => {}} />));
  let seed = 1294;
  const alphabet = "abcXYZ09 <>/&\né";
  for (let index = 0; index < 32; index++) {
    let text = `refusal ${index}: `;
    for (let j = 0; j < index + 1; j++) { seed = (seed * 1664525 + 1013904223) >>> 0; text += alphabet[seed % alphabet.length]; }
    prepare.mockResolvedValueOnce({ status: "refused", reason: "no_remote", message: text });
    await act(async () => [...node.querySelectorAll("button")].find(b => b.textContent === "Push")!.click());
    expect(node.querySelector('[role="alert"]')?.textContent).toBe(text);
    expect(node.querySelector('[role="alert"]')?.children).toHaveLength(0);
  }
});
