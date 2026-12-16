// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { MOCK_APP_HASH, MOCK_APP_OPEN_ID, mockGetPersonalAppOpen } from "../personalAppMock";
import { reportView, resetRetention, RETAINED_VIEWS } from "../mcp-apps/retention";
import { CLOSED_BEFORE_SENT, CLOSED_WHILE_SENDING, PersonalAppOpenCard, WRITE_DECLINED, WRITE_WAITING } from "./PersonalAppOpenCall";
import { FrameActionsContext } from "../mcp-apps/frameActions";

type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
const frame: { onToolCall?: ToolCall; input?: unknown } = {};
/** A call from the view, made the way the frame makes it: inside React's act. */
function callView(tool: string, args: Record<string, unknown>): Promise<unknown> {
  let call!: Promise<unknown>;
  act(() => { call = frame.onToolCall!(tool, args); });
  return call;
}
const view = vi.hoisted(() => ({ near: true }));
vi.mock("../mcp-apps/McpAppFrame", async () => {
  const { useRetainedView } = await import("../mcp-apps/retention");
  return {
    McpAppFrame: ({ onToolCall, input }: { onToolCall: ToolCall; input: unknown }) => { frame.onToolCall = onToolCall; frame.input = input; return <div data-testid="view" />; },
    // The real retention store, with the viewport under the test's control.
    useRetainedFrame: () => [{ current: null }, ...useRetainedView(view.near)],
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
const open = () => mockGetPersonalAppOpen({ sessionId: "session-1", openId: MOCK_APP_OPEN_ID, contentHash: MOCK_APP_HASH });
const exact = '{"recipient":"Ada","text":"hi"}';
beforeEach(() => {
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(bridgeApi, "getPersonalAppOpen").mockResolvedValue(open());
  vi.spyOn(bridgeApi, "isolateAppPreviews").mockResolvedValue(true);
  frame.onToolCall = undefined;
  view.near = true;
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); resetRetention(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function render(readOnly = false) {
  act(() => root.render(<FrameActionsContext.Provider value={{ ask: vi.fn() }}><PersonalAppOpenCard sessionId="session-1" openId={MOCK_APP_OPEN_ID} contentHash={MOCK_APP_HASH} readOnly={readOnly} /></FrameActionsContext.Provider>));
  await settle();
}
const button = (text: string) => [...document.body.querySelectorAll("button")].find(node => node.textContent?.includes(text));

it("shows the locked version, its connection and that writes ask first, prefilled", async () => {
  await render();
  expect(document.body.textContent).toContain("v1");
  expect(document.body.textContent).toContain("claude.ai Slack · via Claude Code");
  expect(document.body.textContent).toContain("Writes ask first");
  expect(frame.input).toEqual({ query: "Ada" });
});

it("a write waits in the sheet with the exact JSON and sends only on approval", async () => {
  const call = vi.spyOn(bridgeApi, "callPersonalAppTool")
    .mockResolvedValueOnce({ kind: "approvalRequired", token: "t1", harness: "codex", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson: exact })
    .mockResolvedValueOnce({ kind: "result", result: { content: [{ type: "text", text: "sent" }] } });
  await render();
  let result: unknown;
  const waiting = callView("slack_send_message", { text: "hi", recipient: "Ada" }).then(value => { result = value; });
  await settle();
  expect(document.body.querySelector('[aria-label="Exact arguments"]')?.textContent).toBe(exact);
  expect(document.body.textContent).toContain("slack_send_message on claude.ai Slack via Codex");
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][0].approvalToken).toBeUndefined();
  await expect(callView("slack_send_message", { text: "again" })).rejects.toThrow("waiting for approval");
  expect(call).toHaveBeenCalledTimes(1);
  act(() => button("Send")!.click());
  await settle(); await waiting;
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ tool: "slack_send_message", approvalToken: "t1" }));
  expect(result).toEqual({ content: [{ type: "text", text: "sent" }] });
  expect(document.body.querySelector('[aria-label="Exact arguments"]')).toBeNull();
});

it("the write sheet and the access details name the account and project", async () => {
  vi.mocked(bridgeApi.getPersonalAppOpen).mockResolvedValueOnce({ ...open(), harness: "codex", account: "work", cwd: "/tmp/qa-work" });
  vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce({ kind: "approvalRequired", token: "t1", harness: "codex", account: "work", cwd: "/tmp/qa-work", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson: exact });
  await render();
  expect(document.body.textContent).toContain("claude.ai Slack · via Codex · work account · project qa-work");
  expect(document.body.querySelector("details")!.textContent).toContain("Account: work");
  expect(document.body.querySelector("details")!.textContent).toContain("Project: /tmp/qa-work");
  const waiting = callView("slack_send_message", { text: "hi", recipient: "Ada" });
  await settle();
  expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("slack_send_message on claude.ai Slack via Codex, work account, project /tmp/qa-work. Send makes this real request. Nothing is sent until you send it.");
  act(() => button("Cancel")!.click());
  await expect(waiting).rejects.toThrow(WRITE_DECLINED);
});

it("an approval for the person's own login says so", async () => {
  vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce({ kind: "approvalRequired", token: "t1", harness: "claude", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson: exact });
  await render();
  const waiting = callView("slack_send_message", { text: "hi" });
  await settle();
  expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("via Claude Code, your own login, user-wide.");
  act(() => button("Cancel")!.click());
  await expect(waiting).rejects.toThrow(WRITE_DECLINED);
});

it("cancelling refuses the view's call and sends nothing", async () => {
  const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce({ kind: "approvalRequired", token: "t1", harness: "claude", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson: exact });
  await render();
  const waiting = callView("slack_send_message", { text: "hi" });
  await settle();
  act(() => button("Cancel")!.click());
  await expect(waiting).rejects.toThrow("declined");
  expect(call).toHaveBeenCalledTimes(1);
});

type Answer = Awaited<ReturnType<typeof bridgeApi.callPersonalAppTool>>;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const offered = (token: string, argumentsJson: string): Answer => ({ kind: "approvalRequired", token, harness: "claude", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson });
/** Every settlement of a view call, in order. */
function track(call: Promise<unknown>, log: string[], name: string) {
  void call.then(() => { log.push(`${name} resolved`); }, (error: Error) => { log.push(`${name} rejected: ${error.message}`); });
}

describe("one write at a time, each call settled once", () => {
  it("a second write while the first is being offered is refused at once and never reaches core", async () => {
    const offer = deferred<Answer>();
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockReturnValueOnce(offer.promise);
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "hi" }), log, "first");
    track(callView("slack_send_message", { text: "hi" }), log, "double click");
    await settle();
    expect(log).toEqual([`double click rejected: ${WRITE_WAITING}`]);
    expect(call).toHaveBeenCalledTimes(1);
    offer.resolve(offered("t1", '{"text":"hi"}'));
    await settle();
    expect(document.body.querySelector('[aria-label="Exact arguments"]')?.textContent).toBe('{"text":"hi"}');
  });

  it("two different writes: only the first is offered and the sheet shows its exact arguments", async () => {
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce(offered("t1", '{"text":"one"}'));
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "one" }), log, "one");
    track(callView("slack_send_message", { text: "two", recipient: "Grace" }), log, "two");
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].arguments).toEqual({ text: "one" });
    expect(document.body.querySelector('[aria-label="Exact arguments"]')?.textContent).toBe('{"text":"one"}');
    expect(log).toEqual([`two rejected: ${WRITE_WAITING}`]);
  });

  it("the first offer answering after the second was refused still opens the sheet for the first", async () => {
    const first = deferred<Answer>();
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockReturnValueOnce(first.promise);
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "one" }), log, "one");
    track(callView("slack_send_message", { text: "two" }), log, "two");
    await settle();
    expect(log, "the second answers first").toEqual([`two rejected: ${WRITE_WAITING}`]);
    first.resolve(offered("t1", '{"text":"one"}'));
    await settle();
    expect(document.body.querySelector('[aria-label="Exact arguments"]')?.textContent).toBe('{"text":"one"}');
    act(() => button("Cancel")!.click());
    await settle();
    expect(log).toEqual([`two rejected: ${WRITE_WAITING}`, `one rejected: ${WRITE_DECLINED}`]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("a rejected offer settles the call with its error and frees the slot", async () => {
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool")
      .mockRejectedValueOnce(new Error("Bridge's background service isn't responding"))
      .mockRejectedValueOnce("a bare string from the host")
      .mockResolvedValueOnce(offered("t3", '{"text":"third"}'));
    await render();
    await expect(callView("slack_send_message", { text: "first" })).rejects.toThrow("background service");
    await expect(callView("slack_send_message", { text: "second" })).rejects.toThrow("a bare string from the host");
    const third = callView("slack_send_message", { text: "third" });
    await settle();
    expect(call).toHaveBeenCalledTimes(3);
    expect(document.body.querySelector('[aria-label="Exact arguments"]')?.textContent).toBe('{"text":"third"}');
    act(() => button("Cancel")!.click());
    await expect(third).rejects.toThrow(WRITE_DECLINED);
  });

  it("unmounting while an offer is in flight rejects once and ignores the late answer", async () => {
    const offer = deferred<Answer>();
    vi.spyOn(bridgeApi, "callPersonalAppTool").mockReturnValueOnce(offer.promise);
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "hi" }), log, "write");
    await settle();
    act(() => root.unmount()); root = createRoot(container);
    await settle();
    expect(log).toEqual([`write rejected: ${CLOSED_BEFORE_SENT}`]);
    offer.resolve(offered("t1", '{"text":"hi"}'));
    await settle();
    expect(log, "no second settlement").toHaveLength(1);
    expect(document.body.querySelector('[aria-label="Exact arguments"]')).toBeNull();
  });

  it("every call settles exactly once across approve, deny, refusal, failure and unmount", async () => {
    const sending = deferred<Answer>();
    vi.spyOn(bridgeApi, "callPersonalAppTool")
      .mockResolvedValueOnce(offered("t1", '{"text":"approve"}'))
      .mockResolvedValueOnce({ kind: "result", result: { content: [{ type: "text", text: "sent" }] } })
      .mockResolvedValueOnce(offered("t2", '{"text":"deny"}'))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(offered("t3", '{"text":"closing"}'))
      .mockReturnValueOnce(sending.promise);
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "approve" }), log, "approve");
    await settle();
    track(callView("slack_send_message", { text: "refused" }), log, "refused");
    act(() => button("Send")!.click());
    await settle();
    track(callView("slack_send_message", { text: "deny" }), log, "deny");
    await settle();
    act(() => button("Cancel")!.click());
    await settle();
    track(callView("slack_send_message", { text: "fail" }), log, "fail");
    await settle();
    track(callView("slack_send_message", { text: "closing" }), log, "closing");
    await settle();
    act(() => button("Send")!.click());
    await settle();
    act(() => root.unmount()); root = createRoot(container);
    sending.resolve({ kind: "result", result: { content: [{ type: "text", text: "late" }] } });
    await settle();
    expect(log).toEqual([
      `refused rejected: ${WRITE_WAITING}`,
      "approve resolved",
      `deny rejected: ${WRITE_DECLINED}`,
      "fail rejected: offline",
      `closing rejected: ${CLOSED_WHILE_SENDING}`,
    ]);
  });
});

it("the frame is held while a write waits, past the bound, and released like any other after", async () => {
  vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce(offered("t1", '{"text":"hi"}'));
  const viewNode = () => document.body.querySelector('[data-testid="view"]');
  const others = (count: number) => act(() => {
    for (let index = 0; index < count; index += 1) { const key = Symbol(`other ${index}`); reportView(key, true); reportView(key, false); }
  });
  await render();
  const waiting = callView("slack_send_message", { text: "hi" });
  await settle();
  view.near = false; await render();
  others(RETAINED_VIEWS * 2);
  expect(viewNode(), "held while the sheet waits").not.toBeNull();
  act(() => button("Cancel")!.click());
  await expect(waiting).rejects.toThrow(WRITE_DECLINED);
  await settle();
  expect(viewNode(), "seen just now when the hold ended").not.toBeNull();
  others(RETAINED_VIEWS);
  expect(viewNode()).toBeNull();
});

it("reads answer at once, need isolation, and history is read-only", async () => {
  const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValue({ kind: "result", result: { content: [{ type: "text", text: "Ada" }] } });
  await render();
  await expect(callView("slack_search_users", { query: "Ada" })).resolves.toEqual({ content: [{ type: "text", text: "Ada" }] });
  act(() => root.unmount()); root = createRoot(container);
  vi.mocked(bridgeApi.isolateAppPreviews).mockResolvedValueOnce(false);
  await render();
  await expect(callView("slack_search_users", {})).rejects.toThrow("Bridge Mac app");
  act(() => root.unmount()); root = createRoot(container);
  await render(true);
  await expect(callView("slack_send_message", {})).rejects.toThrow("history");
  expect(button("Revise")!.disabled).toBe(true);
  expect(call).toHaveBeenCalledTimes(1);
});

it("says when an app runs through OpenCode", async () => {
  vi.mocked(bridgeApi.getPersonalAppOpen).mockResolvedValueOnce({ ...open(), harness: "opencode" });
  await render();
  expect(document.body.textContent).toContain("via OpenCode");
  expect(document.body.textContent).toContain("Less safe");
  expect(document.body.textContent).toContain("own discretion");
});

describe("the approval is modal", () => {
  const offer = (): Answer => offered("t1", exact);
  const key = (name: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

  it("renders outside the card as a modal dialog, with focus on Cancel and the exact arguments", async () => {
    vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce(offer());
    await render();
    const waiting = callView("slack_send_message", { text: "hi", recipient: "Ada" });
    await settle();
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(container.contains(dialog), "portalled over the window, not inside the card").toBe(false);
    expect(dialog.getAttribute("aria-label")).toBe("Confirm connector action");
    expect(dialog.querySelector('[aria-label="Exact arguments"]')!.textContent).toBe(exact);
    await settle();
    expect(document.activeElement?.textContent, "the safe choice has focus").toContain("Cancel");
    act(() => button("Cancel")!.click());
    await expect(waiting).rejects.toThrow(WRITE_DECLINED);
    await settle();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Escape declines once and sends nothing", async () => {
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValueOnce(offer());
    await render();
    const log: string[] = [];
    track(callView("slack_send_message", { text: "hi" }), log, "write");
    await settle(); await settle();
    key("Escape");
    await settle();
    key("Escape");
    await settle();
    expect(log).toEqual([`write rejected: ${WRITE_DECLINED}`]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("an open that cannot be read", () => {
  it("offers Try again in a chat card, and reads again without repeating any call", async () => {
    vi.mocked(bridgeApi.getPersonalAppOpen).mockReset().mockRejectedValueOnce(new Error("This app is unavailable here")).mockResolvedValue(open());
    const call = vi.spyOn(bridgeApi, "callPersonalAppTool");
    await render();
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
    act(() => button("Try again")!.click());
    await settle();
    expect(bridgeApi.getPersonalAppOpen).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector("[data-testid=view]")).not.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("in the pane asks for a fresh open once on its own, then leaves it to Try again", async () => {
    vi.mocked(bridgeApi.getPersonalAppOpen).mockReset().mockRejectedValue(new Error("This app is unavailable here"));
    const asked: boolean[] = [];
    let automatic = true;
    const onExpired = (manual: boolean) => { asked.push(manual); if (manual) return true; const did = automatic; automatic = false; return did; };
    const show = () => act(() => root.render(<PersonalAppOpenCard openId={MOCK_APP_OPEN_ID} contentHash={MOCK_APP_HASH} readOnly={false} onExpired={onExpired} />));
    show();
    await settle();
    expect(asked, "the pane reopened it without asking").toEqual([false]);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    // The fresh open fails too: now the person decides.
    act(() => root.render(<div />));
    show();
    await settle();
    expect(document.body.querySelector('[role="alert"]')!.textContent).toContain("This app couldn't open");
    act(() => button("Try again")!.click());
    expect(asked).toEqual([false, false, true]);
  });

  it("a saved app says approving sends a real request, and never that writes are only shown", async () => {
    vi.mocked(bridgeApi.isolateAppPreviews).mockResolvedValue(false);
    act(() => root.render(<PersonalAppOpenCard openId={MOCK_APP_OPEN_ID} contentHash={MOCK_APP_HASH} readOnly={false} />));
    vi.mocked(bridgeApi.getPersonalAppOpen).mockResolvedValue({ ...open(), prefill: undefined });
    await settle();
    expect(document.body.textContent).toContain("approving it sends a real request to claude.ai Slack");
    expect(document.body.textContent).toContain("approving one sends a real request");
    expect(document.body.textContent).not.toContain("Writes still show what would be sent");
  });
});
