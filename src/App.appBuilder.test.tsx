// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { resetAppsStore } from "./apps/store";
import { resetMockApps } from "./appsMock";
import type { BridgeState, Session } from "./types";

const chat: Session = { continuationFidelity: "native", harness: "claude", id: "a", kind: "chat", label: "Chat a", metricSource: "provider", restorationMode: "fresh", status: "ready", title: "Title a" };
const state: BridgeState = { projects: [], workspaces: [], sessions: [chat], events: [] };
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

/** The Store's builder entry, through the real window: issue #1562. */
describe("building an app from the Store", () => {
  let container: HTMLDivElement;
  let root: Root;
  let AppComponent: typeof import("./App")["App"];

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, String(value)); }, removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear(), key: () => null, length: 0 },
    });
    resetMockApps();
    resetAppsStore();
    vi.spyOn(bridgeApi, "state").mockImplementation(async () => state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    ({ App: AppComponent } = await import("./App"));
  }, 30_000);

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetMockApps();
    resetAppsStore();
    vi.restoreAllMocks();
  });

  const composer = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(composer(), text);
    composer().dispatchEvent(new Event("input", { bubbles: true }));
  });
  async function openStore() {
    await act(async () => { container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!.click(); });
    const tile = document.body.querySelector<HTMLElement>('[role="option"][aria-label^="Store"]');
    expect(tile, "the Store in the launcher").toBeTruthy();
    await act(async () => { tile!.click(); });
    await wait(60);
  }
  const named = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent?.includes(label)) as HTMLButtonElement | undefined;

  it("starts a new chat with the request in its composer, unsent, and leaves the open chat's text alone", async () => {
    const send = vi.spyOn(bridgeApi, "createChat");
    await act(async () => { root.render(<AppComponent />); });
    await wait(40);
    await act(async () => { (container.querySelector('button[data-tip^="Title a"]') as HTMLButtonElement).click(); });
    await wait(20);
    await type("my unsent text");
    await wait(20);

    await openStore();
    expect(named("Build an MCP app"), "beside the Store's search").toBeTruthy();
    await act(async () => { named("Build an MCP app")!.click(); });
    await wait(60);
    expect(composer().value).toContain("Build me a personal app with apps_draft");
    expect(composer().value).not.toContain("my unsent text");
    expect(send, "nothing is sent on its own").not.toHaveBeenCalled();

    // Back in the chat that was open, its own draft is still there.
    await act(async () => { (container.querySelector('button[data-tip^="Title a"]') as HTMLButtonElement).click(); });
    await wait(40);
    expect(composer().value).toBe("my unsent text");
  });

  it("Edit in chat from a saved row starts a chat that names the app id", async () => {
    await act(async () => { root.render(<AppComponent />); });
    await wait(40);
    await openStore();
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="More for Slack DM"]')!.click(); });
    const edit = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => (node.getAttribute("aria-label") ?? node.textContent ?? "").includes("Edit Slack DM in chat"));
    expect(edit, "Edit in chat in the row's menu").toBeTruthy();
    await act(async () => { edit!.click(); });
    await wait(60);
    expect(composer().value).toContain("(app_id: slack-dm), starting from version 1");
    expect(composer().value, "a user-wide app needs no question").not.toContain("ask me which connection");
  });

  const editSlack = async () => {
    await openStore();
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="More for Slack DM"]')!.click(); });
    const edit = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => (node.getAttribute("aria-label") ?? node.textContent ?? "").includes("Edit Slack DM in chat"));
    await act(async () => { edit!.click(); });
    await wait(60);
  };
  const inProject = async (cwd: string) => {
    const list = await bridgeApi.listApps();
    vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...list, personal: (list.personal ?? []).map(entry => ({ ...entry, app: { ...entry.app, cwd, account: "work" } })) });
  };
  const billing = { id: "w-billing", title: "billing", path: "/Users/me/billing", status: "ready", createdAt: "2026-12-01T00:00:00Z", additions: 0, deletions: 0, dirtyFiles: 0 } as BridgeState["workspaces"][number];

  it("Edit in chat for a project's app starts the chat in that project, on its account", async () => {
    vi.spyOn(bridgeApi, "state").mockImplementation(async () => ({ ...state, workspaces: [billing] }));
    await inProject("/Users/me/billing");
    const resolve = vi.spyOn(bridgeApi, "resolveChatSettings");
    await act(async () => { root.render(<AppComponent />); });
    await wait(40);
    await editSlack();
    const asked = resolve.mock.calls.map(call => call[0]);
    expect(asked.some(params => params.workspaceId === "w-billing" && params.overrides?.model?.harness === "claude" && params.overrides.model.account === "work"), JSON.stringify(asked.at(-1))).toBe(true);
    expect(composer().value).toContain("(app_id: slack-dm)");
    expect(composer().value).not.toContain("ask me which connection");
  });

  it("Edit in chat for an app whose project is not open asks for a connection first", async () => {
    await inProject("/Users/me/gone");
    await act(async () => { root.render(<AppComponent />); });
    await wait(40);
    await editSlack();
    expect(composer().value).toContain("could not start on the project at /Users/me/gone");
    expect(composer().value).toContain("Before you call apps_draft, ask me which connection to use.");
  });
});
