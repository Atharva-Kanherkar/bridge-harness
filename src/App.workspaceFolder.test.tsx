// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { ConfiguredChatResult } from "./protocol/generated/protocol";
import type { Workspace } from "./types";

let container: HTMLDivElement;
let root: Root;

const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;

async function typeAndSubmit(composer: HTMLTextAreaElement, text: string) {
  await act(async () => {
    setTextareaValue.call(composer, text);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}

/** Projects is an app: the Apps row opens the launcher, and its tile opens it. */
async function openProjects() {
  await act(async () => container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!.click());
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"][aria-label^="Projects"]')!.click());
}
const buttonByText = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.textContent?.includes(text));

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe("new project folder flow (#351)", () => {
  it("asks before opening the folder picker, then reuses a repeat pick", async () => {
    const create = vi.spyOn(bridgeApi, "createWorkspace");
    const connect = vi.spyOn(bridgeApi, "connectWorkspaceFolder");
    await openProjects();
    await settle();

    await act(async () => buttonByText("New project")!.click());
    await settle();
    expect(document.body.textContent).toContain("Start with a conversation");
    expect(create).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    await act(async () => buttonByText("Choose a folder")!.click());
    await settle();

    expect(create).toHaveBeenCalledWith("project");
    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0][1]).toBe("/Users/you/Developer/project");
    expect(container.textContent).not.toContain("Workspace name");

    await openProjects();
    await settle();
    await act(async () => buttonByText("New project")!.click());
    await settle();
    await act(async () => buttonByText("Choose a folder")!.click());
    await settle();
    expect(create).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("brings an archived project back when its folder is added again", async () => {
    const pick = async () => {
      await openProjects();
      await settle();
      await act(async () => buttonByText("New project")!.click());
      await settle();
      await act(async () => buttonByText("Choose a folder")!.click());
      await settle();
    };
    await pick();
    const added = (await bridgeApi.state()).workspaces.find(item => item.path === "/Users/you/Developer/project")!;
    expect(added).toBeTruthy();
    await act(async () => { await bridgeApi.archiveProject(added.id); });
    await settle();
    expect((await bridgeApi.state()).workspaces.some(item => item.id === added.id)).toBe(false);
    const create = vi.spyOn(bridgeApi, "createWorkspace");
    const connect = vi.spyOn(bridgeApi, "connectWorkspaceFolder");
    const restore = vi.spyOn(bridgeApi, "unarchiveProject");

    await pick();

    expect(restore).toHaveBeenCalledWith(added.id);
    expect(create).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect((await bridgeApi.state()).workspaces.filter(item => item.path === "/Users/you/Developer/project")).toHaveLength(1);
    expect(container.textContent).toContain("Project restored");
  });

  it("opens a direct-chat draft when that project choice is selected", async () => {
    const create = vi.spyOn(bridgeApi, "createConfiguredChat");
    localStorage.setItem("bridge.chat.lastWorkspaceId", "demo-1");
    await openProjects();
    await settle();

    await act(async () => buttonByText("New project")!.click());
    await settle();
    await act(async () => buttonByText("Start a chat")!.click());
    await settle();

    const context = container.querySelector<HTMLElement>('[aria-label="Chat context"]')!;
    expect(context.textContent).toContain("No project");
    expect(context.textContent).not.toContain("Build session supervisor");

    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(composer).toBeDefined();
    await typeAndSubmit(composer, "help me plan this project");
    await settle();

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).toMatchObject({ workspaceId: null, overrides: { target: { kind: "direct" } } });
    const created: ConfiguredChatResult = await create.mock.results[0]!.value;
    expect(created.configuration.settings.target).toEqual({ kind: "direct" });
    expect(created.state.sessions.find(item => item.id === created.sessionId)?.workspaceId).toBeNull();
  });
});

describe("welcome composer resolves a pasted repo directly (#288)", () => {
  it("clones a bare repo URL, clears the composer, and starts the next message in that workspace", async () => {
    const clone = vi.spyOn(bridgeApi, "cloneWorkspaceRepo");
    const create = vi.spyOn(bridgeApi, "createConfiguredChat");
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;

    await typeAndSubmit(composer, "https://github.com/rimo/bridge-harness");
    await settle();

    expect(clone).toHaveBeenCalledWith("https://github.com/rimo/bridge-harness");
    // No session exists yet after a clone, so <Welcome> stays mounted — the
    // resolved URL must not linger in the box (#413 review finding 1).
    expect(composer.value).toBe("");

    const clonedState = await clone.mock.results[0]!.value;
    const cloned = (clonedState.workspaces as Workspace[]).find(item => item.title === "bridge-harness");
    expect(cloned).toBeDefined();

    await typeAndSubmit(composer, "what does this repo do?");
    await settle();

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0].workspaceId).toBe(cloned!.id);
    const created: ConfiguredChatResult = await create.mock.results[0]!.value;
    expect(created.configuration.settings.createWorktree).toBe(false);
    expect(created.state.sessions.find(item => item.id === created.sessionId)?.workspaceId).toBe(cloned!.id);
  });

  it("leaves an ordinary message alone", async () => {
    const clone = vi.spyOn(bridgeApi, "cloneWorkspaceRepo");
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeAndSubmit(composer, "what does this project do?");
    await settle();

    expect(clone).not.toHaveBeenCalled();
  });
});

describe("welcome composer works with no model adapter installed (#413 review finding 2)", () => {
  it("still resolves a pasted repo URL when every adapter is unavailable", async () => {
    const base = await bridgeApi.health();
    vi.spyOn(bridgeApi, "health").mockResolvedValue({
      ...base,
      adapters: base.adapters.map(adapter => ({ ...adapter, available: false, authState: "signed_out" as const })),
    });
    const clone = vi.spyOn(bridgeApi, "cloneWorkspaceRepo");

    const bareContainer = document.createElement("div");
    document.body.append(bareContainer);
    const bareRoot = createRoot(bareContainer);
    await act(async () => bareRoot.render(<App />));
    await settle();

    // No adapters means no chat is possible, but opening a project needs none —
    // the composer must stay typable, unlike before this fix.
    const composer = bareContainer.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(composer.disabled).toBe(false);

    await typeAndSubmit(composer, "https://github.com/rimo/bridge-harness");
    await settle();

    expect(clone).toHaveBeenCalledWith("https://github.com/rimo/bridge-harness");

    act(() => bareRoot.unmount());
    bareContainer.remove();
  });
});
