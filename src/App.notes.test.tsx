// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { mockCreatePage, resetMockNotes, setMockNotesPassDelay } from "./notesMock";
import { mockAddPageComment, resetMockComments } from "./commentsMock";
import { installExternalLinkHandler } from "./externalLinks";
import { setPagesOrigin } from "./artifactLinks";

// Notes inside the real App: what a Start from a note hands to the chat path,
// and which defaults the pickers start from.

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown> = {};
    open() {}
    loadAddon() {}
    dispose() {}
    onData() { return { dispose() {} }; }
    write() {}
    writeln() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe() { this.callback([{ contentRect: { width: 1280 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}
const wait = async (ms: number) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); await settle(2); };
const buttons = (scope: ParentNode = container) => [...scope.querySelectorAll<HTMLButtonElement>("button")];
const byLabel = (label: string, scope: ParentNode = container) => buttons(scope).find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
async function click(element: Element | undefined) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(2);
}
async function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => { setter.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const selectedHarness = (scope: Element) => scope.querySelector("[role='listbox'][aria-label='Chat harness'] [role='option'][aria-selected='true'] [data-option-label]")?.textContent;

async function openNotes() {
  // Notes is an app: the Apps row opens the launcher, and its tile opens Notes.
  await click(buttons(container.querySelector("nav[aria-label='Main navigation']")!).find(node => node.getAttribute("aria-label")?.startsWith("Apps")));
  await click(document.body.querySelector("[role='option'][aria-label^='Notes']") ?? undefined);
  // The screen (and its editor) is a lazy chunk: wait for it, not a fixed time.
  for (let tries = 0; tries < 100 && !container.querySelector("aside[aria-label='Notes list']"); tries += 1) await wait(50);
}

/** A page titled `title`, opened. */
async function newPage(title: string) {
  await click(byLabel("New page"));
  await wait(50);
  const field = container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")!;
  await act(async () => { field.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
  await type(field, title);
  await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await wait(50);
}

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  await bridgeApi.resetModelProfiles();
});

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
      key: () => null,
      length: 0,
    },
  });
  resetMockNotes();
  resetMockComments();
  setMockNotesPassDelay(5);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

async function mountApp() {
  await act(async () => root.render(<App />));
  await settle();
  const recommended = buttons().find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await click(recommended); await settle(4); }
}

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

describe("Notes in the App", () => {
  it("marks a commented passage, opens its thread from the mark, and counts open threads", { timeout: 15_000 }, async () => {
    const page = mockCreatePage({ title: "Launch plan", content: "We ship on Friday.\n" });
    await mockAddPageComment({ pageId: page.id, body: "Too soon?", anchor: { exact: "Friday", prefix: "We ship on ", suffix: ".\n", startUtf16: 11, endUtf16: 17, versionHash: null, headingSlug: null } });
    installExternalLinkHandler();
    await mountApp();
    const link = document.createElement("a");
    link.setAttribute("href", `bridge://p/${page.id}`);
    container.append(link);
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    for (let tries = 0; tries < 100 && !container.querySelector(".note-comment-anchor"); tries += 1) await wait(50);
    expect(container.querySelector(".note-comment-anchor")?.textContent).toBe("Friday");
    expect(byLabel("Comments1")?.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("aside[aria-label='Comments']")).toBeNull();
    const view = (container.querySelector(".note-editor") as HTMLElement & { editor: import("@tiptap/core").Editor }).editor.view;
    await act(async () => { view.someProp("handleClick", handle => handle(view, 13, new MouseEvent("click"))); });
    await settle();
    const rail = container.querySelector("aside[aria-label='Comments']")!;
    expect(rail.textContent).toContain("Too soon?");
    expect(rail.querySelector("article[aria-current='true']")).toBeTruthy();
    expect(container.querySelector(".note-comment-anchor.is-active")).toBeTruthy();
    await click(byLabel("Resolve", rail));
    expect(container.querySelector(".note-comment-anchor")).toBeNull();
    expect(byLabel("Comments")?.getAttribute("aria-pressed")).toBe("true");
    await click(byLabel("Close comments"));
    expect(container.querySelector("aside[aria-label='Comments']")).toBeNull();
  });

  it("a note link in a chat opens that page in Notes", { timeout: 15_000 }, async () => {
    installExternalLinkHandler();
    const page = mockCreatePage({ title: "Linked from chat", content: "" });
    await mountApp();
    expect(container.querySelector("aside[aria-label='Notes list']")).toBeNull();
    const link = document.createElement("a");
    link.setAttribute("href", `bridge://p/${page.id}`);
    link.textContent = "Linked from chat";
    container.append(link);
    let prevented = false;
    await act(async () => { prevented = !link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(prevented).toBe(true);
    for (let tries = 0; tries < 100 && container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")?.value !== "Linked from chat"; tries += 1) await wait(50);
    expect(container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")?.value).toBe("Linked from chat");
  });

  it("a shared page link in a chat opens it in Notes, on the pages host too", { timeout: 15_000 }, async () => {
    installExternalLinkHandler();
    const signedOut = await bridgeApi.accountStatus();
    vi.spyOn(bridgeApi, "accountStatus").mockResolvedValue({ ...signedOut, state: "signed_in", user: { id: "user_demo", email: "ada@example.com", name: "Ada Lovelace" } });
    await mountApp();
    const link = document.createElement("a");
    link.setAttribute("href", "https://pages.bridge.test/a/art_mockshared00000000000002");
    link.textContent = "Onboarding";
    container.append(link);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    // The pages host comes from the account status, read once the app mounts.
    for (let tries = 0; tries < 40; tries += 1) {
      await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
      await wait(50);
      if (container.querySelector("main article h1")?.textContent === "Onboarding notes") break;
    }
    expect(container.querySelector("main article h1")?.textContent).toBe("Onboarding notes");
    expect(windowOpen).not.toHaveBeenCalledWith(expect.stringContaining("pages.bridge.test"), expect.anything(), expect.anything());
  });

  it("signed out, a pages host link stays a web link and opens in the browser", { timeout: 15_000 }, async () => {
    installExternalLinkHandler();
    setPagesOrigin(null);
    await mountApp();
    const link = document.createElement("a");
    const url = "https://pages.bridge.test/p/pub_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";
    link.setAttribute("href", url);
    link.textContent = "Public page";
    container.append(link);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    for (let tries = 0; tries < 40 && !windowOpen.mock.calls.length; tries += 1) await wait(50);
    expect(windowOpen).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
    expect(container.querySelector("aside[aria-label='Notes list']")).toBeNull();
  });

  it("preselects the saved application chat default in every picker", async () => {
    const view = await bridgeApi.getChatDefaults();
    await bridgeApi.saveChatDefaults({ defaults: { ...view.application.defaults, model: { harness: "claude", model: "claude-opus-5-5" } }, expectedRevision: view.application.revision });
    await mountApp();
    await openNotes();
    await newPage("Defaults check");
    await click(byLabel("Start a chat"));
    expect(selectedHarness(container.querySelector("[aria-label='Start a chat']")!)).toBe("Claude");
    await click(byLabel("Start a chat"));
    await click(byLabel("Structure"));
    const pass = container.querySelector("[aria-label='Structure options'] [role='listbox'] [role='option'][aria-selected='true'] [data-option-label]");
    expect(pass?.textContent).toBe("Claude");
  });

  it("starts a No project chat when worktrees are a saved default", async () => {
    const view = await bridgeApi.getChatDefaults();
    await bridgeApi.saveChatDefaults({ defaults: { ...view.application.defaults, createWorktree: true }, expectedRevision: view.application.revision });
    await mountApp();
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    const submit = vi.spyOn(bridgeApi, "submitInput");
    await openNotes();
    await newPage("Plan the offsite");
    await click(byLabel("Start a chat"));
    const picker = container.querySelector("[aria-label='Start a chat']")!;
    expect(picker.querySelector("[role='listbox'][aria-label='Project'] [aria-selected='true'] [data-option-label]")?.textContent).toBe("No project");
    await click(byLabel("Start", picker));
    await wait(200);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ workspaceId: null, overrides: { target: { kind: "direct" }, createWorktree: false } });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("starts a chat for a note titled like a command, and the brief reaches the chat", async () => {
    await mountApp();
    const submit = vi.spyOn(bridgeApi, "submitInput");
    await openNotes();
    await newPage("/find syntax");
    await click(byLabel("Start a chat"));
    await click(byLabel("Start", container.querySelector("[aria-label='Start a chat']")!));
    await wait(200);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][1]).toContain("/find syntax");
    expect(submit.mock.calls[0][1].startsWith("/")).toBe(false);
  });
});
