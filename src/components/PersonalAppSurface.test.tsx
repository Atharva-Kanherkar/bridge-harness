// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { loadApps, resetAppsStore } from "../apps/store";
import { MOCK_PERSONAL_APP, mockDeletePersonalApp, mockSetAppEnabled, resetMockApps } from "../appsMock";
import { MOCK_APP_HASH, MOCK_APP_SURFACE_ID } from "../personalAppMock";
import { OPENCODE_APPS_OFF, PersonalAppSurface } from "./PersonalAppSurface";

type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
const frame: { onToolCall?: ToolCall } = {};
/** A call from the view, made the way the frame makes it: inside React's act. */
function callView(tool: string, args: Record<string, unknown>): Promise<unknown> {
  let call!: Promise<unknown>;
  act(() => { call = frame.onToolCall!(tool, args); });
  return call;
}
vi.mock("../mcp-apps/McpAppFrame", () => ({
  McpAppFrame: ({ onToolCall }: { onToolCall: ToolCall }) => { frame.onToolCall = onToolCall; return <div data-testid="view" />; },
  useRetainedFrame: () => [{ current: null }, true, <T,>(call: Promise<T>) => call],
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  localStorage.clear(); resetMockApps(); resetAppsStore();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(bridgeApi, "isolateAppPreviews").mockResolvedValue(true);
  frame.onToolCall = undefined;
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); resetMockApps(); resetAppsStore(); });
const settle = () => act(async () => { await loadApps(); await new Promise(resolve => setTimeout(resolve, 0)); });

it("opens a surface on mount, calls with no chat, and closes it on unmount", async () => {
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  const closed = vi.spyOn(bridgeApi, "closePersonalAppSurface");
  const get = vi.spyOn(bridgeApi, "getPersonalAppOpen");
  const call = vi.spyOn(bridgeApi, "callPersonalAppTool");
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle();
  expect(opened).toHaveBeenCalledWith("slack-dm");
  expect(get).toHaveBeenCalledWith({ sessionId: undefined, openId: MOCK_APP_SURFACE_ID, contentHash: MOCK_APP_HASH });
  expect(container.textContent).toContain("Access · ");
  expect(container.textContent, "revising needs a chat").not.toContain("Revise");
  await act(async () => { await callView("slack_search_users", { query: "Ada" }); });
  expect(call.mock.calls[0][0].sessionId).toBeUndefined();
  act(() => root.render(<div />));
  await settle();
  expect(closed).toHaveBeenCalledWith(MOCK_APP_SURFACE_ID);
});

it("keeps what the app can reach one press away in the toolbar", async () => {
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle();
  const access = [...container.querySelectorAll<HTMLButtonElement>("header button")].find(node => node.textContent?.startsWith("Access · "))!;
  expect(access.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { access.click(); });
  const panel = document.querySelector(`[aria-label="What ${MOCK_PERSONAL_APP.name} can reach"]`)!;
  for (const tool of [...MOCK_PERSONAL_APP.reads, ...MOCK_PERSONAL_APP.writes]) expect(panel.textContent).toContain(tool);
});

it("says when the app is off, without opening it, and turns it back on", async () => {
  mockSetAppEnabled(MOCK_PERSONAL_APP.id, false);
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  expect(container.textContent).toContain("Slack DM is turned off.");
  expect(opened).not.toHaveBeenCalled();
  const turnOn = [...container.querySelectorAll("button")].find(node => node.textContent === "Turn on")!;
  await act(async () => { turnOn.click(); });
  await settle(); await settle();
  expect(opened).toHaveBeenCalledWith("slack-dm");
});

it("says when the app was deleted", async () => {
  mockDeletePersonalApp(MOCK_PERSONAL_APP.id);
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  expect(container.textContent).toContain("This app was deleted.");
});

it("never lets an abandoned open replace a newer pane's open", async () => {
  // The review's case: pane A's open is slow; the person leaves and comes
  // back, so pane B opens. Core replaces the last surface on every open, so
  // B must not start until A has opened and closed itself.
  const order: string[] = [];
  let releaseA!: () => void;
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface").mockImplementation(async () => {
    const n = opened.mock.calls.length;
    order.push(`open ${n}`);
    if (n === 1) await new Promise<void>(resolve => { releaseA = resolve; });
    order.push(`opened ${n}`);
    return { openId: `open-${n}`, appId: "slack-dm", version: 1, contentHash: MOCK_APP_HASH };
  });
  const closed = vi.spyOn(bridgeApi, "closePersonalAppSurface").mockImplementation(async openId => { order.push(`close ${openId}`); return { closed: true }; });
  // Never answers: a card that fails to read its open asks for a fresh one,
  // which is its own test below.
  vi.spyOn(bridgeApi, "getPersonalAppOpen").mockReturnValue(new Promise(() => undefined));
  act(() => root.render(<PersonalAppSurface key="a" appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  act(() => root.render(<div />));
  act(() => root.render(<PersonalAppSurface key="b" appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  expect(order, "B waits for A").toEqual(["open 1"]);
  releaseA();
  await settle(); await settle();
  expect(order).toEqual(["open 1", "opened 1", "close open-1", "open 2", "opened 2"]);
  expect(closed).not.toHaveBeenCalledWith("open-2");
  expect(container.querySelector("[data-personal-app-surface]")).not.toBeNull();
});

const buttonNamed = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent === label) as HTMLButtonElement | undefined;

it("opening shows the skeleton under a line that names the app", async () => {
  // Opens for one app run one at a time, so this one is let go at the end.
  let finish!: (value: Awaited<ReturnType<typeof bridgeApi.openPersonalAppSurface>>) => void;
  vi.spyOn(bridgeApi, "openPersonalAppSurface").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  const region = container.querySelector('[aria-label="Opening Slack DM"]')!;
  expect(region.getAttribute("aria-busy")).toBe("true");
  expect(region.textContent).toContain("Opening Slack DM…");
  expect(region.querySelector(".skeleton-shimmer"), "the project's loading skeleton").not.toBeNull();
  finish({ openId: MOCK_APP_SURFACE_ID, appId: "slack-dm", version: 1, contentHash: MOCK_APP_HASH });
  await settle(); await settle();
});

it("a failed open offers Try again, which opens again", async () => {
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface").mockRejectedValueOnce(new Error("claude.ai Slack is not connected in Claude Code; connect it there, then try again"));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("not connected in Claude Code");
  await act(async () => { buttonNamed("Try again")!.click(); });
  await settle(); await settle();
  expect(opened).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Access · ");
});

it("OpenCode turned off shows the full guidance and Open Settings, and never changes the setting", async () => {
  const listed = await bridgeApi.listApps();
  vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, personal: listed.personal!.map(entry => ({ ...entry, app: { ...entry.app, harness: "opencode" } })) });
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue({ values: { allowOpencodeAppCourier: false } } as never);
  const save = vi.spyOn(bridgeApi, "saveAppPreferences");
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface").mockRejectedValue(new Error("Personal apps through OpenCode are off. They are less safe: OpenCode reaches MCP servers only through its code mode."));
  const settings = vi.fn();
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} onOpenSettings={settings} />));
  await settle(); await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(OPENCODE_APPS_OFF);
  expect(OPENCODE_APPS_OFF, "the remedy survives, not only the first sentence").toContain("turn them on in Settings, Permissions");
  act(() => buttonNamed("Open Settings")!.click());
  expect(settings).toHaveBeenCalledTimes(1);
  await act(async () => { buttonNamed("Try again")!.click(); });
  await settle(); await settle();
  expect(opened).toHaveBeenCalledTimes(2);
  expect(save, "Bridge never turns a provider on by itself").not.toHaveBeenCalled();
});

it("an OpenCode app that fails for another reason gets the plain error", async () => {
  const listed = await bridgeApi.listApps();
  vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, personal: listed.personal!.map(entry => ({ ...entry, app: { ...entry.app, harness: "opencode" } })) });
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue({ values: { allowOpencodeAppCourier: true } } as never);
  vi.spyOn(bridgeApi, "openPersonalAppSurface").mockRejectedValue(new Error("railway is not connected in OpenCode; connect it there, then try again"));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} onOpenSettings={vi.fn()} />));
  await settle(); await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("not connected in OpenCode");
  expect(buttonNamed("Open Settings")).toBeUndefined();
});

it("before the list answers it never says the app was deleted, and a failed list offers Try again", async () => {
  const list = vi.spyOn(bridgeApi, "listApps").mockReturnValue(new Promise(() => undefined));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(container.textContent).not.toContain("deleted");
  expect(container.querySelector('[aria-label="Loading your apps"]')).not.toBeNull();
  act(() => root.unmount()); root = createRoot(container); resetAppsStore();
  list.mockRejectedValue(new Error("Bridge daemon is unreachable"));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Bridge's background service isn't responding.");
  expect(container.textContent).not.toContain("deleted");
  list.mockRestore();
  await act(async () => { buttonNamed("Try again")!.click(); });
  await settle(); await settle();
  expect(container.textContent).toContain("Access · ");
});

it("an app core could not read says so instead of claiming it was deleted", async () => {
  vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ apps: [], personal: [], unreadablePersonal: [{ id: MOCK_PERSONAL_APP.id, version: 1 }] });
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Bridge can't read this app's stored version");
  expect(container.textContent).not.toContain("deleted");
});

it("an app deleted and made again under the same id and version reopens once, clearing the old approval", async () => {
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  const closed = vi.spyOn(bridgeApi, "closePersonalAppSurface");
  vi.spyOn(bridgeApi, "callPersonalAppTool").mockResolvedValue({ kind: "approvalRequired", token: "t1", harness: "claude", server: "claude.ai Slack", tool: "slack_send_message", argumentsJson: "{}" });
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle();
  expect(opened).toHaveBeenCalledTimes(1);
  const waiting = callView("slack_send_message", {});
  waiting.catch(() => undefined);
  await settle();
  expect(document.body.querySelector('[role="dialog"]'), "the old app's write waits for approval").not.toBeNull();

  // One coalesced refresh: same id, version 1 again, the same content even,
  // a new name and no writes. Only the lock time says it is another app.
  const list = await bridgeApi.listApps();
  const recreated = { ...MOCK_PERSONAL_APP, name: "Slack lookup", writes: [], lockedAt: "2026-12-16T09:00:00Z" };
  vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...list, personal: [{ app: recreated, enabled: true, pinned: null }] });
  await settle(); await settle();
  expect(container.querySelector("h1, [data-app-toolbar-name]")?.textContent ?? container.textContent).toContain("Slack lookup");
  expect(opened, "reopened exactly once").toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledWith(MOCK_APP_SURFACE_ID);
  expect(document.body.querySelector('[role="dialog"]'), "the old approval went with the old surface").toBeNull();
  await expect(waiting).rejects.toThrow("closed before");
  expect(container.textContent).toContain("Access · 1 read, 0 writes");
});

it("a new content hash under the same version also reopens", async () => {
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle();
  const list = await bridgeApi.listApps();
  vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...list, personal: [{ app: { ...MOCK_PERSONAL_APP, contentHash: `sha256:${"b".repeat(64)}` }, enabled: true, pinned: null }] });
  await settle(); await settle();
  expect(opened).toHaveBeenCalledTimes(2);
});

it("Turn on that fails says so beside the button and stays on the off screen", async () => {
  mockSetAppEnabled(MOCK_PERSONAL_APP.id, false);
  const enable = vi.spyOn(bridgeApi, "setAppEnabled").mockRejectedValueOnce(new Error("The daemon is not running"));
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle();
  const turnOn = () => [...container.querySelectorAll("button")].find(node => node.textContent?.includes("Turn on"))!;
  await act(async () => { turnOn().click(); });
  await settle();
  expect(container.textContent).toContain("Slack DM is turned off.");
  expect(container.querySelector('[role="alert"]'), "the failure is on screen").not.toBeNull();
  expect(opened).not.toHaveBeenCalled();
  // The same button works once the daemon answers.
  await act(async () => { turnOn().click(); });
  await settle(); await settle();
  expect(enable).toHaveBeenCalledTimes(2);
  expect(opened).toHaveBeenCalledWith("slack-dm");
});

it("an open that cannot be read is opened again once, then offers Try again", async () => {
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface");
  const read = vi.spyOn(bridgeApi, "getPersonalAppOpen").mockRejectedValue(new Error("This app is unavailable here"));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await settle(); await settle(); await settle();
  expect(opened, "one reopen without asking").toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("This app couldn't open");
  read.mockRestore();
  await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent?.includes("Try again"))!.click(); });
  await settle(); await settle();
  expect(opened).toHaveBeenCalledTimes(3);
  expect(container.querySelector("[data-testid=view]")).not.toBeNull();
});

const V2_HASH = `sha256:${"c".repeat(64)}`;
const viewShown = () => container.querySelector("[data-testid=view]") !== null;

const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

it("a newer version than the list shows stays unmounted until the list names it", async () => {
  await act(async () => { await loadApps(); });
  const list = await bridgeApi.listApps();
  let answer!: (value: typeof list) => void;
  vi.spyOn(bridgeApi, "listApps").mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface").mockResolvedValue({ openId: "open-v2", contentHash: V2_HASH } as never);
  const read = vi.spyOn(bridgeApi, "getPersonalAppOpen").mockReturnValue(new Promise(() => undefined));
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await tick(); await tick();
  expect(opened).toHaveBeenCalledTimes(1);
  expect(read, "v2 is not read or shown under v1's access").not.toHaveBeenCalled();
  expect(container.textContent).toContain("Access · 1 read, 1 write");
  expect(container.textContent).toContain("Opening Slack DM");
  // The slow list answers with v2: the pane reopens and both agree.
  const v2 = { ...MOCK_PERSONAL_APP, version: 2, contentHash: V2_HASH, writes: [] };
  await act(async () => { answer({ ...list, personal: [{ app: v2, enabled: true, pinned: null }] }); });
  await tick(); await tick();
  expect(opened).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith({ sessionId: undefined, openId: "open-v2", contentHash: V2_HASH });
  expect(container.textContent).toContain("Access · 1 read, 0 writes");
});

it("a rejected list read keeps the mismatched version closed and offers Try again", async () => {
  await act(async () => { await loadApps(); });
  vi.spyOn(bridgeApi, "listApps").mockRejectedValue(new Error("The daemon is not running"));
  const opened = vi.spyOn(bridgeApi, "openPersonalAppSurface").mockResolvedValue({ openId: "open-v2", contentHash: V2_HASH } as never);
  act(() => root.render(<PersonalAppSurface appId={MOCK_PERSONAL_APP.id} />));
  await tick(); await tick();
  expect(viewShown()).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("couldn't read its new version's access");
  await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent?.includes("Try again"))!.click(); });
  await tick(); await tick();
  expect(opened).toHaveBeenCalledTimes(2);
  expect(viewShown()).toBe(false);
});
