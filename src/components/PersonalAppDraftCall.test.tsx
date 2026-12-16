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
import { AppNavigationContext, type AppNavigation } from "../apps/navigation";
import { resetAppsStore } from "../apps/store";
import { mockSetAppEnabled, resetMockApps } from "../appsMock";
type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
const frame: { onToolCall?: ToolCall } = {};
/** A call from the view, made the way the frame makes it: inside React's act. */
function callView(tool: string, args: Record<string, unknown>): Promise<unknown> {
  let call!: Promise<unknown>;
  act(() => { call = frame.onToolCall!(tool, args); });
  return call;
}
const view = vi.hoisted(() => ({ near: true, mounts: 0, state: "ready" as "loading" | "waiting" | "ready" | "failed", report: undefined as undefined | ((state: "loading" | "waiting" | "ready" | "failed") => void) }));
vi.mock("../mcp-apps/McpAppFrame", async () => {
  const { useEffect } = await import("react");
  const { useRetainedView } = await import("../mcp-apps/retention");
  return {
    McpAppFrame: ({ personalView, onToolCall, onState }: { personalView: { html: string }; onToolCall: ToolCall; onState?: (state: typeof view.state) => void }) => {
      frame.onToolCall = onToolCall;
      view.report = onState;
      // The view finishes its handshake at once unless a test says otherwise.
      useEffect(() => { view.mounts += 1; }, []);
      useEffect(() => { onState?.(view.state); }, [onState]);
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
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); vi.spyOn(bridgeApi, "getPersonalAppDraft").mockResolvedValue(draft()); vi.spyOn(bridgeApi, "isolateAppPreviews").mockResolvedValue(true); frame.onToolCall = undefined; view.near = true; view.mounts = 0; view.state = "ready"; view.report = undefined; resetAppsStore(); resetMockApps(); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); resetRetention(); resetAppsStore(); resetMockApps(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const navigation: AppNavigation = { openApp: vi.fn(), startAppChat: vi.fn() };
async function render(readOnly = false, ask = vi.fn()) { act(() => root.render(<AppNavigationContext.Provider value={navigation}><FrameActionsContext.Provider value={{ ask }}><PersonalAppDraftCall item={item} sessionId="session-1" readOnly={readOnly} /></FrameActionsContext.Provider></AppNavigationContext.Provider>)); await settle(); return ask; }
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

it("a stale wider-access review shows the fresh diff and needs a new decision", async () => {
  const lock = vi.spyOn(bridgeApi, "lockPersonalApp").mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: ["slack_update_message"], targetChanged: false, review: "review:one" });
  await render();
  await click("Lock version");
  const confirm = () => container.querySelector('[aria-label="Confirm wider access"]')!.textContent;
  expect(confirm()).toContain("New writes: slack_update_message");
  expect(confirm()).not.toContain("changed while you were reviewing");
  // Another lock moved the baseline: core stores nothing and reports again.
  lock.mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: ["slack_send_message", "slack_update_message"], targetChanged: false, review: "review:two" });
  await click("Allow access and lock");
  expect(lock).toHaveBeenLastCalledWith({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH, allowWider: true, review: "review:one" });
  expect(confirm()).toContain("changed while you were reviewing");
  expect(confirm()).toContain("New writes: slack_send_message, slack_update_message");
  expect(container.textContent).not.toContain("Version locked");
  lock.mockResolvedValueOnce({ kind: "locked", app: { version: 3 } as never });
  await click("Allow access and lock");
  expect(lock).toHaveBeenLastCalledWith({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH, allowWider: true, review: "review:two" });
  expect(container.textContent).toContain("Locked · v3");
});
it("a preview that has not started cannot be locked, and a failed one offers Fix in chat", async () => {
  view.state = "waiting";
  const lock = vi.spyOn(bridgeApi, "lockPersonalApp");
  const ask = await render();
  expect(button("Lock version").disabled).toBe(true);
  expect(container.querySelector("[data-preview-status]")!.textContent).toBe("Starting");
  act(() => button("Lock version").click());
  expect(lock).not.toHaveBeenCalled();
  act(() => view.report!("failed"));
  expect(button("Lock version").disabled).toBe(true);
  expect(container.querySelector("[data-preview-status]")!.textContent).toBe("Didn't start");
  await click("Fix in chat");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("did not complete the MCP Apps handshake"));
  // The retried view initializes: ready, and still untested.
  act(() => view.report!("ready"));
  expect(button("Lock version").disabled).toBe(false);
  expect(container.querySelector("[data-preview-status]")!.textContent).toBe("Ready · Untested");
  expect(button("Fix in chat")).toBeUndefined();
});
it("a simulated write gets the host's own Nothing sent record, and a call that answered reads Tried", async () => {
  const preview = vi.spyOn(bridgeApi, "previewPersonalAppTool").mockResolvedValue({ content: [{ type: "text", text: "ok" }], structuredContent: { preview: true }, isError: false });
  await render();
  expect(container.querySelector('[aria-label="Simulated actions"]')).toBeNull();
  await callView("slack_send_message", { recipient: "Ada", text: "Hello" });
  await settle();
  const record = container.querySelector('[aria-label="Simulated actions"]')!;
  expect(record.textContent).toContain("Preview only · Nothing sent");
  expect(record.textContent).toContain("slack_send_message would go to claude.ai Slack via Claude Code, your own login, user-wide.");
  expect(record.querySelector("pre")!.textContent).toBe(JSON.stringify({ recipient: "Ada", text: "Hello" }, null, 2));
  expect(container.querySelector("[data-preview-status]")!.textContent).toBe("Ready · Tried");
  // A read is live: it leaves no simulated record.
  await callView("slack_search_users", { query: "Ada" });
  await settle();
  expect(record.querySelectorAll("li")).toHaveLength(1);
  expect(preview).toHaveBeenCalledTimes(2);
});
it("a preview of an app that is off says so, makes no call and leads back to the Store", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockResolvedValue({ ...draft(), locked: true, appOff: true });
  mockSetAppEnabled("slack-dm", false);
  const preview = vi.spyOn(bridgeApi, "previewPersonalAppTool");
  await render();
  await settle();
  expect(container.querySelector('[data-personal-app-state="off"]')).not.toBeNull();
  expect(container.textContent).toContain("This app is turned off, so its preview makes no calls.");
  await expect(callView("slack_search_users", { query: "Ada" })).rejects.toThrow("turned off");
  await expect(callView("slack_send_message", { text: "Hi" })).rejects.toThrow("turned off");
  expect(preview).not.toHaveBeenCalled();
  await click("Open the Store");
  expect(navigation.openApp).toHaveBeenCalledWith("store");
  expect(button("Open now")).toBeUndefined();
});
it("a draft that cannot be loaded can be read again or asked for anew", async () => {
  vi.mocked(bridgeApi.getPersonalAppDraft).mockReset().mockRejectedValueOnce(new Error("This app draft expired; ask for a new preview")).mockResolvedValue(draft());
  const ask = await render();
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  await click("Ask for a new preview");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("apps_draft"));
  await click("Try again");
  expect(bridgeApi.getPersonalAppDraft).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[data-testid=preview]")).not.toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
it("a locked card offers Open now, Pin and Edit in chat", async () => {
  vi.spyOn(bridgeApi, "lockPersonalApp").mockResolvedValueOnce({ kind: "locked", app: { version: 2 } as never });
  const pin = vi.spyOn(bridgeApi, "setAppPinned");
  const ask = await render();
  await settle();
  expect(button("Open now")).toBeUndefined();
  await click("Lock version");
  await click("Open now");
  expect(navigation.openApp).toHaveBeenCalledWith("personal:slack-dm");
  await click("Pin");
  expect(pin).toHaveBeenCalledWith("slack-dm", true);
  expect(container.querySelector('[role="status"]')!.textContent).toContain("Pinned Slack DM");
  expect(button("Pinned").disabled).toBe(true);
  await click("Edit in chat");
  expect(ask).toHaveBeenLastCalledWith(expect.stringContaining("(app_id: slack-dm), starting from version 2"));
});

it("an acceptance core refuses as stale closes the review, saves nothing and leaves a plain Lock", async () => {
  const lock = vi.spyOn(bridgeApi, "lockPersonalApp").mockResolvedValueOnce({ kind: "widens", addedReads: [], addedWrites: ["slack_send_message"], targetChanged: false, review: "review:one" });
  await render();
  await click("Lock version");
  lock.mockRejectedValueOnce(new Error("this app was locked again while you were reviewing; nothing was saved. Lock this version again to replace the newer one"));
  await click("Allow access and lock");
  expect(container.querySelector('[aria-label="Confirm wider access"]'), "the spent review is gone").toBeNull();
  expect(container.textContent).toContain("locked again while you were reviewing");
  expect(container.textContent).not.toContain("Version locked");
  expect(button("Lock version").disabled).toBe(false);
  // The next Lock is a fresh comparison: no acceptance rides along.
  lock.mockResolvedValueOnce({ kind: "locked", app: { version: 3 } as never });
  await click("Lock version");
  expect(lock).toHaveBeenLastCalledWith({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH, allowWider: false });
  expect(container.textContent).toContain("Locked · v3");
});

it("a locked card whose static view never shakes hands shows no startup badge", async () => {
  view.state = "waiting";
  try {
    await render();
    expect(container.querySelector("[data-preview-status]")?.textContent, "an unlocked draft is still starting").toBe("Starting");
    act(() => root.unmount());
    root = createRoot(container);
    vi.spyOn(bridgeApi, "getPersonalAppDraft").mockResolvedValue({ ...draft(), locked: true });
    await render();
    expect(container.querySelector("[data-testid=preview]"), "its view is on screen").not.toBeNull();
    expect(container.querySelector("[data-preview-status]"), "nothing claims it is starting").toBeNull();
    expect(container.textContent).toContain("Locked");
    // A locked view that does fail still says so.
    act(() => view.report?.("failed"));
    expect(container.querySelector("[data-preview-status]")?.textContent).toBe("Didn't start");
  } finally { view.state = "ready"; }
});
