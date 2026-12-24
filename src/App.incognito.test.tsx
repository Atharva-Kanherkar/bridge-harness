// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";

// An incognito chat, driven through the real App on the api layer's mock
// backend: the draft's switch, what the create asks the host for, and how the
// started chat says that ending it erases it.

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  store.set("bridge.chat.lastWorkspaceId", "demo-1");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await settle(20);
  const recommended = [...container.querySelectorAll("button")]
    .find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle(40);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

async function settle(ms: number) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}
const byLabel = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.getAttribute("aria-label") === label);
const incognitoButton = () => byLabel("New incognito chat");
const composer = () => container.querySelector<HTMLTextAreaElement>("textarea");

async function type(field: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function pressEnter(field: HTMLTextAreaElement) {
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}
async function openDraft() {
  await act(async () => byLabel("New Chat")!.click());
  await settle(20);
}
async function openIncognito() {
  await act(async () => incognitoButton()!.click());
  await settle(20);
}

describe("incognito chat", () => {
  it("starts a direct chat outside any project with incognito set and no warm harness", async () => {
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("false");
    await openIncognito();
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(composer()?.placeholder).toMatch(/keeps nothing/);

    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await type(composer()!, "a private question");
    await act(async () => pressEnter(composer()!));
    await settle(80);

    expect(create).toHaveBeenCalledTimes(1);
    const params = create.mock.calls[0][0];
    expect(params).toMatchObject({ workspaceId: null, incognito: true });
    expect(params.overrides?.target).toEqual({ kind: "direct" });
    expect(params.autoMode).toBeUndefined();
    expect(params.reservedId).toBeUndefined();
    expect(params.overrides?.createWorktree).toBeUndefined();

    // The started chat says what ending it does, in its toolbar and in the rail.
    const notice = container.querySelector("[data-incognito-notice]");
    expect(notice?.textContent).toMatch(/deletes this chat when you end it or quit/);
    expect(container.querySelector("[data-incognito-badge]")).toBeTruthy();
    expect(container.querySelector("[data-sidebar-incognito]")).toBeTruthy();
  });

  it("an ordinary chat sends no incognito flag and shows no notice", async () => {
    await openDraft();
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await type(composer()!, "an ordinary question");
    await act(async () => pressEnter(composer()!));
    await settle(80);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].incognito).toBeUndefined();
    expect(container.querySelector("[data-incognito-notice]")).toBeNull();
    expect(container.querySelector("[data-incognito-badge]")).toBeNull();
  });

  it("text left on an unsent incognito chat is not carried into the next new chat", async () => {
    await openIncognito();
    await type(composer()!, "a private question");
    const row = [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')]
      .find(button => !(button.dataset.tip ?? "").startsWith("Usage"))!;
    await act(async () => row.click());
    await settle(60);
    expect(container.querySelector("[data-incognito-intro]")).toBeNull();

    await openDraft();
    expect(composer()!.value).toBe("");
  });

  it("the incognito draft says what it is and hides the controls it cannot use", async () => {
    // An ordinary draft: the greeting, Auto mode, the project strip and list.
    expect(container.querySelector("[data-incognito-intro]")).toBeNull();
    expect(container.querySelector('[data-auto-mode="auto"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Choose a project"]')).toBeTruthy();
    const workMode = () => container.querySelector('[aria-label^="Work mode:"]');
    expect(workMode()).toBeTruthy();

    await openIncognito();
    const intro = container.querySelector("[data-incognito-intro]");
    expect(intro?.querySelector("h1")?.textContent).toBe("Incognito chat");
    expect(intro?.textContent).toMatch(/deletes this chat when you end it or quit/);
    expect(intro?.textContent).toMatch(/stays out of search and memory/);
    expect(intro?.textContent).toMatch(/saves no session|may save a transcript/);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector('[data-auto-mode="auto"]')).toBeNull();
    expect(container.querySelector('[aria-label="Choose a project"]')).toBeNull();
    expect(workMode()).toBeNull();
  });

  it("Leave incognito, pressing the incognito button again, or a plain New Chat turn incognito off", async () => {
    await openIncognito();
    const leave = [...container.querySelectorAll<HTMLButtonElement>("[data-incognito-intro] button")]
      .find(button => button.textContent === "Leave incognito");
    expect(leave).toBeTruthy();
    await act(async () => leave!.click());
    await settle(20);
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("[data-incognito-intro]")).toBeNull();
    expect(container.querySelector('[data-auto-mode="auto"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Choose a project"]')).toBeTruthy();
    expect(composer()?.placeholder).not.toMatch(/keeps nothing/);

    await openIncognito();
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("true");
    await openIncognito();
    await settle(20);
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("[data-incognito-intro]")).toBeNull();

    await openIncognito();
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("true");
    await openDraft();
    expect(incognitoButton()?.getAttribute("aria-pressed")).toBe("false");
    expect(composer()?.placeholder).not.toMatch(/keeps nothing/);
  });

  it("ending the chat warns it is erased, then says Bridge kept nothing", async () => {
    await openIncognito();
    await type(composer()!, "a private question");
    await act(async () => pressEnter(composer()!));
    await settle(80);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const archive = vi.spyOn(bridgeApi, "archiveChat");
    const end = [...container.querySelectorAll<HTMLButtonElement>("[data-incognito-notice] button")]
      .find(button => button.textContent === "End chat");
    expect(end).toBeTruthy();
    await act(async () => end!.click());
    await settle(40);

    expect(confirm.mock.calls[0][0]).toMatch(/erases this incognito chat and keeps nothing/);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(container.textContent).toMatch(/was erased\. Bridge kept nothing of it\./);
    expect(container.querySelector("[data-incognito-notice]")).toBeNull();
  });
});
