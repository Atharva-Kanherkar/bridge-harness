// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationItem } from "../conversation";
import { bridgeApi } from "../api";
import { MOCK_APP_DRAFT_ID, MOCK_APP_HASH, mockGetPersonalAppDraft } from "../personalAppMock";
import { PersonalAppDraftCall } from "./PersonalAppDraftCall";
import { reportView, resetRetention, RETAINED_VIEWS } from "../mcp-apps/retention";
import { FrameActionsContext } from "../mcp-apps/frameActions";
type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
const frame: { onToolCall?: ToolCall } = {};
/** A call from the view, made the way the frame makes it: inside React's act. */
function callView(tool: string, args: Record<string, unknown>): Promise<unknown> {
  let call!: Promise<unknown>;
  act(() => { call = frame.onToolCall!(tool, args); });
  return call;
}
const view = vi.hoisted(() => ({ near: true, mounts: 0 }));
vi.mock("../mcp-apps/McpAppFrame", async () => {
  const { useEffect } = await import("react");
  const { useRetainedView } = await import("../mcp-apps/retention");
  return {
    McpAppFrame: ({ personalView, onToolCall }: { personalView: { html: string }; onToolCall: ToolCall }) => {
      frame.onToolCall = onToolCall;
      useEffect(() => { view.mounts += 1; }, []);
      return <div data-testid="preview">{personalView.html.length} bytes</div>;
    },
    // The real retention store, with the viewport under the test's control.
    useRetainedFrame: () => [{ current: null }, ...useRetainedView(view.near)],
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
const item: ConversationItem = { key: "k", type: "activity", eventId: 1, sequence: 1, turn: 1, text: "", status: "completed", data: { name: "mcp__bridge__apps_draft", input: { view_html: "untrusted streamed HTML" }, aggregatedOutput: JSON.stringify({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH }) } };
const draft = () => ({ ...mockGetPersonalAppDraft({ sessionId: "session-1", draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH }), locked: false });
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); vi.spyOn(bridgeApi, "getPersonalAppDraft").mockResolvedValue(draft()); vi.spyOn(bridgeApi, "isolateAppPreviews").mockResolvedValue(true); frame.onToolCall = undefined; view.near = true; view.mounts = 0; });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); resetRetention(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function render(readOnly = false, ask = vi.fn()) { act(() => root.render(<FrameActionsContext.Provider value={{ ask }}><PersonalAppDraftCall item={item} sessionId="session-1" readOnly={readOnly} /></FrameActionsContext.Provider>)); await settle(); return ask; }
const button = (text: string) => [...container.querySelectorAll("button")].find(node => node.textContent?.includes(text))!;
const click = async (text: string) => { act(() => button(text).click()); await settle(); };
it("fetches canonical content and revises through the composer action", async () => {
  const ask = await render();
  expect(bridgeApi.getPersonalAppDraft).toHaveBeenCalledWith({ sessionId: "session-1", draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH });
  expect(container.textContent).toContain("Preview only");
  expect(container.textContent).not.toContain("untrusted streamed HTML");
  await click("Revise");expect(ask).toHaveBeenCalledWith(expect.stringContaining("app_id: slack-dm"));
});
it("requires explicit second confirmation before locking wider access", async () => {
  const lock = vi.spyOn(bridgeApi, "lockPersonalApp").mockResolvedValueOnce({ kind: "widens", addedReads: ["slack_get_channel"], addedWrites: [], targetChanged: false });
  await render();await click("Lock version");
  expect(lock).toHaveBeenCalledWith({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH, allowWider: false });
  expect(container.textContent).toContain("New reads: slack_get_channel");expect(lock).toHaveBeenCalledTimes(1);
  lock.mockResolvedValueOnce({ kind: "locked", app: {} as never });
  await click("Allow access and lock");
  expect(lock).toHaveBeenLastCalledWith({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH, allowWider: true });
  expect(container.textContent).toContain("Version locked");
});
it("wider access names an account-only change and a project-only change", async () => {
  const own = { harness: "claude", server: "claude.ai Slack" };
  const lock = vi.spyOn(bridgeApi, "lockPersonalApp")
    .mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: [], targetChanged: true, before: own, after: { ...own, account: "work" } });
  await render();
  await click("Lock version");
  const confirm = () => container.querySelector('[aria-label="Confirm wider access"]')!.textContent;
  expect(confirm()).toContain("Account changes from your own login to work.");
  expect(confirm()).not.toContain("Project changes");
  await click("Cancel");
  lock.mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: [], targetChanged: true, before: own, after: { ...own, cwd: "/tmp/qa-work" } });
  await click("Lock version");
  expect(confirm()).toContain("Project changes from user-wide to /tmp/qa-work.");
  expect(confirm()).not.toContain("Account changes");
  expect(confirm(), "never the old sentence that repeats the label").not.toContain("Target changes to");
});
it("an older daemon's widening without connections keeps the old sentence", async () => {
  vi.spyOn(bridgeApi, "lockPersonalApp").mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: [], targetChanged: true });
  await render();
  await click("Lock version");
  expect(container.querySelector('[aria-label="Confirm wider access"]')!.textContent).toContain("Target changes to claude.ai Slack via Claude Code.");
});
it("the access details and header name the account and project", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockResolvedValueOnce({ ...draft(), harness: "codex", account: "work", cwd: "/Users/me/repo" });
  await render();
  expect(container.textContent).toContain("claude.ai Slack · via Codex · work account · project repo");
  const details = container.querySelector("details")!.textContent;
  expect(details).toContain("Account: work");
  expect(details).toContain("Project: /Users/me/repo");
  act(() => root.unmount()); root = createRoot(container);
  await render();
  expect(container.querySelector("details")!.textContent).toContain("Account: your own login");
  expect(container.querySelector("details")!.textContent).toContain("Project: user-wide");
});
it("history disables Lock and Revise, and locked previews remain labelled preview-only", async () => {
  await render(true);expect(button("Lock version").disabled).toBe(true);expect(button("Revise").disabled).toBe(true);
  expect(container.textContent).toContain("Live tools and changes are disabled");
});
it("restores locked state and surfaces fetch/lock errors", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockResolvedValueOnce({ ...draft(), locked: true });
  await render();expect(button("Version locked").disabled).toBe(true);expect(container.textContent).toContain("Preview only");
});
it("reports unavailable previews without rendering a frame", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockRejectedValueOnce(new Error("expired"));
  await render();expect(container.textContent).toContain("Couldn't load the app preview.");expect(container.querySelector('[data-testid="preview"]')).toBeNull();
});
it("reports failed locks and allows a retry without changing the hash", async () => {
  vi.spyOn(bridgeApi, "lockPersonalApp").mockRejectedValueOnce(new Error("draft changed"));
  await render();await click("Lock version");expect(container.querySelector('[role="alert"]')?.textContent).toBe("Draft changed.");expect(button("Lock version").disabled).toBe(false);
});
it("mounts the view only after isolation settles, and refuses live reads when it is not isolated", async () => {
  let settleIsolation!: (value: boolean) => void;
  vi.mocked(bridgeApi.isolateAppPreviews).mockReturnValueOnce(new Promise(resolve => { settleIsolation = resolve; }));
  const preview = vi.spyOn(bridgeApi, "previewPersonalAppTool").mockResolvedValue({ content: [] });
  await render();
  expect(container.querySelector('[data-testid="preview"]')).toBeNull();
  await act(async () => { settleIsolation(false); });await settle();
  expect(container.querySelector('[data-testid="preview"]')).not.toBeNull();
  expect(container.textContent).toContain("Live reads run only in the Bridge Mac app");
  await expect(callView("slack_search_users", { query: "Ada" })).rejects.toThrow("Bridge Mac app");
  expect(preview).not.toHaveBeenCalled();
  await callView("slack_send_message", { text: "hi" });
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ tool: "slack_send_message" }));
});
it("allows live reads once the host confirms isolation", async () => {
  const preview = vi.spyOn(bridgeApi, "previewPersonalAppTool").mockResolvedValue({ content: [] });
  await render();
  expect(container.textContent).not.toContain("Bridge Mac app");
  await callView("slack_search_users", { query: "Ada" });
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ tool: "slack_search_users" }));
});
it("treats a failed isolation check as not isolated", async () => {
  vi.mocked(bridgeApi.isolateAppPreviews).mockRejectedValueOnce(new Error("no webview"));
  await render();
  await expect(callView("slack_search_users", {})).rejects.toThrow("Bridge Mac app");
});
it("names the agent whose connection the app uses", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockResolvedValueOnce({ ...draft(), harness: "codex" });
  await render();
  expect(container.textContent).toContain("claude.ai Slack · via Codex");
});
it("says when a draft runs through OpenCode", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockResolvedValueOnce({ ...draft(), harness: "opencode" });
  await render();
  expect(container.textContent).toContain("tools are not verified");
});
it("the preview frame stays mounted after it scrolls away and comes back, within the bound", async () => {
  const preview = () => container.querySelector('[data-testid="preview"]');
  await render();
  expect(preview()).not.toBeNull();
  for (let crossing = 0; crossing < 3; crossing += 1) {
    view.near = false; await render();
    expect(preview(), "kept off screen").not.toBeNull();
    view.near = true; await render();
  }
  expect(view.mounts, "the same view throughout").toBe(1);
  // Cards seen later take its place once there are more than the bound.
  view.near = false; await render();
  act(() => { for (let index = 0; index < RETAINED_VIEWS; index += 1) { const key = Symbol(`later ${index}`); reportView(key, true); reportView(key, false); } });
  expect(preview(), "released past the bound").toBeNull();
  view.near = true; await render();
  expect(preview()).not.toBeNull();
  expect(view.mounts, "a released view starts fresh").toBe(2);
});
