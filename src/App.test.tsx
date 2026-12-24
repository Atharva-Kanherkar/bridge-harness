// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
// xterm paints to canvas, which jsdom lacks; the pane's own suite covers the
// terminal wiring, and here it only needs to mount.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown> = {};
    unicode = { activeVersion: "" };
    modes = { bracketedPasteMode: false };
    cols = 80;
    rows = 24;
    open() {}
    loadAddon() {}
    dispose() {}
    onData() { return { dispose() {} }; }
    onBinary() { return { dispose() {} }; }
    attachCustomKeyEventHandler() {}
    write(_data: string, done?: () => void) { done?.(); }
    writeln() {}
    reset() {}
    resize() {}
    focus() {}
    blur() {}
    hasSelection() { return false; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
// The WebGL renderer draws a canvas at import; jsdom has none.
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class { onContextLoss() { return { dispose() {} }; } dispose() {} } }));

// Spy on the headline without changing its behaviour, so a test can assert
// what the welcome hero feeds it (the owning project name, not the workspace
// title).
vi.mock("./greetings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./greetings")>();
  return { ...actual, welcomeHeadline: vi.fn(actual.welcomeHeadline) };
});

import { App, ChatModelControl } from "./App";
import { welcomeHeadline } from "./greetings";
// Pre-resolve the lazy pane chunks so Suspense settles inside act().
import "./components/TerminalPane";
import "./components/CodePanel";
import type { AdapterDescriptor } from "./types";
import { bridgeApi } from "./api";
import { pinsOf, resetAppsStore } from "./apps/store";
import { resetMockApps } from "./appsMock";
import { SPLIT_VIEWPORT_WIDTH } from "./dockLayout";
import { SHORTCUTS } from "./keymap";
import { agentName } from "./components/agentIdentity";
import { reportDaemonCallFailure, reportWebDaemonStatus, resetDaemonConnection } from "./daemonConnection";

// jsdom has no Web Animations API; Base UI's dialog asks for running
// animations when it closes.
if (typeof Element !== "undefined" && !Element.prototype.getAnimations) {
  Element.prototype.getAnimations = () => [];
}

const adapters: AdapterDescriptor[] = [
  {
    id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: [], unavailableReason: null,
    models: [{ id: "gpt-balanced", label: "GPT Balanced", tier: "standard", defaultForTier: true }], defaultModel: "gpt-balanced",
  },
  {
    id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: [], unavailableReason: null,
    models: [{ id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true }], defaultModel: "opus",
  },
];

describe("ChatModelControl", () => {
  it("shows the exact orchestrator runtime and explains a model switch", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const onChange = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" roleLabel="Orchestrator" compact onChange={onChange} />));

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Orchestrator model: Codex GPT Balanced"]')!;
    expect(trigger.textContent).toContain("Codex · GPT Balanced");
    await act(async () => trigger.click());
    expect(container.textContent).toContain("Switching restarts the provider session. History stays.");

    const opus = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Claude Opus"))!;
    await act(async () => opus.click());
    expect(onChange).toHaveBeenCalledWith("claude", "opus", null);
    await act(async () => root.unmount());
  });
});

// The Cursor sidebar mock rendered invented repos and no session list. The
// real rail is the only rail; this guard keeps the mock from coming back.
describe("shell flags", () => {
  it("ships the real rail, not the Cursor sidebar mock", () => {
    const source = readFileSync(join(__dirname, "App.tsx"), "utf8");
    expect(source).not.toContain("SHOW_CURSOR_SIDEBAR_MOCK");
    expect(source).not.toContain("CursorSidebarMock");
    expect(source).not.toContain("RightRailPreview");
    expect(source).not.toContain("NewChatDialog");
    expect(source).toContain("BridgeSidebar");
    // Every screen the old rows opened is an app now, opened through one path.
    expect(source).toContain("onOpenApps={() => setLauncherOpen(true)}");
    expect(source).toContain("onOpenApp={openApp}");
    expect(source).toContain('if (view !== "memory") setMemoryDraft(null)');
    expect(source).toContain('view === "workflows"');
    expect(source).not.toContain("Scheduled tasks");
    expect(source).toContain("chromeFullscreen");
    expect(source).toContain("data-flush-window");
    expect(source).toContain("setLayoutFullscreenDocument");
    expect(source).toContain("notifyLayoutFullscreen");
    expect(source).not.toContain("chromeFullscreen && <AppTitleBar");
    // A hidden rail has no header to hold them, so the chrome row does — and
    // the panel button is then the only pointer route back to the sidebar.
    expect(source).toContain("WindowHistoryChevrons");
    expect(source).toContain("WindowPanelButton");
    expect(source).toContain("sidebarHidden={sidebarCollapsed}");
    expect(source).not.toContain('paradigm === "grid" ? "Focus" : "Agent Fleet"');
    expect(source).toContain("showWindowNav");
    expect(source).toContain("flex h-[100dvh] flex-row");
  });

  it("does not statically import the look-at preview in the production entry", () => {
    const source = readFileSync(join(__dirname, "main.tsx"), "utf8");
    expect(source).not.toMatch(/^import \{ RightRailPreview \}/m);
    expect(source).toContain('import("./previews/RightRailPreview")');
  });

  it("mounts every window inside one tooltip group", () => {
    // Without the provider each tooltip waits its full delay, even when the
    // pointer only moved to the next button on the same toolbar.
    const source = readFileSync(join(__dirname, "main.tsx"), "utf8");
    expect(source).toContain("root.render(<TooltipProvider>");
    expect(source.match(/root\.render\(/g)).toHaveLength(1);
  });
});

// ── The dock in the real App ─────────────────────────────────────────────────
// Contract: testing/feat-dock-shell.md §4 and §5. These mount the whole App on
// the mock api. jsdom has no ResizeObserver, so a controllable stand-in drives
// the section width the sheet threshold reads.

let observedWidth = 1280;
const resizeObservers = new Set<MockResizeObserver>();
class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeObservers.add(this);
  }
  observe() {
    this.callback([{ contentRect: { width: observedWidth } } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {
    resizeObservers.delete(this);
  }
}
function fireSectionWidth(width: number) {
  observedWidth = width;
  act(() => {
    resizeObservers.forEach(observer =>
      observer.callback([{ contentRect: { width } } as ResizeObserverEntry], observer as unknown as ResizeObserver));
  });
}

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

async function mountApp() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
}

const chatRows = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')];
const dockToggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Toggle dock"]');
const dockAside = () => container.querySelector<HTMLElement>('aside[aria-label="Dock"]');
const composer = () => container.querySelector<HTMLTextAreaElement>("textarea");
const click = async (element: Element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle(2);
};
const key = async (init: KeyboardEventInit) => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  });
  await settle(1);
};
const chord = { altKey: true, metaKey: true };
/** Every app opens from the launcher now: the Apps row, then its tile. */
const launcherOption = (name: string) => document.body.querySelector<HTMLElement>(`[role="option"][aria-label^="${name}"]`);
const openFromLauncher = async (name: string) => {
  await click(container.querySelector('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!);
  const option = launcherOption(name);
  if (!option) throw new Error(`no ${name} in the launcher`);
  await click(option);
};

/** Open a workspace session identified by its Review pill. The pill counts
 * the chat's own changes: in the browser mock, demo-1's chats own "2 files"
 * and demo-2's own "1 file" (see `mockSessionChanges`). */
async function openWorkspaceSession(pill: string) {
  for (const row of chatRows()) {
    await click(row);
    if (container.querySelector(`button[aria-label="Review this chat's changes in ${pill}"]`)) return;
  }
  throw new Error(`no session showed "${pill}"`);
}

describe("the dock in the session view", () => {
  beforeAll(async () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    await bridgeApi.resetModelProfiles();
  });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // The environment's storage shim is read-only-ish (no clear/removeItem), so
    // each test gets a fresh full stub, the same way the sidebar tests do.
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
    observedWidth = 1280;
  });

  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    container?.remove();
    resizeObservers.clear();
  });
  // The mock state's workspace ("Build session supervisor") sits under a project
  // named "Bridge"; the hero must name the project, not the workspace's own title.
  it("feeds the welcome hero its owning project name, not the workspace title", async () => {
    vi.mocked(welcomeHeadline).mockClear();
    // Select the mock workspace ("Build session supervisor", project "Bridge")
    // as the welcome target, the way returning to a repo would.
    localStorage.setItem("bridge.chat.lastWorkspaceId", "demo-1");
    await mountApp();
    const welcomeCalls = vi.mocked(welcomeHeadline).mock.calls;
    expect(welcomeCalls.length).toBeGreaterThan(0);
    // Once the workspace resolves, the hero is fed the owning project ("Bridge").
    expect(welcomeCalls.at(-1)?.[0]).toBe("Bridge");
    // The hero streams its lines in; the accessible copy is the whole first line.
    expect(container.querySelector("h1 .sr-only")?.textContent).toBe("What should we build in Bridge?");
    // And it is never fed the workspace's own title, on any render.
    expect(welcomeCalls.some(args => args[0] === "Build session supervisor")).toBe(false);
  });

  it("services a tray refresh without raising the app or opening an in-app meter", async () => {
    let trayAction: ((action: "refresh") => void) | undefined;
    const onTray = vi.spyOn(bridgeApi, "onMeterTray").mockImplementation(async handler => {
      trayAction = handler;
      return () => undefined;
    });
    const reveal = vi.spyOn(bridgeApi, "revealMainWindow").mockResolvedValue();
    const refresh = vi.spyOn(bridgeApi, "refreshMeter").mockResolvedValue();
    await mountApp();

    await act(async () => { trayAction?.("refresh"); });
    await settle(2);

    expect(refresh).toHaveBeenCalledTimes(1);
    // The tray must not pull the main window forward — that is what made a
    // menu-bar click feel like it opened "in the app", and the reveal it
    // attempted was the ungranted `window.show` IPC behind the error banner.
    expect(reveal).not.toHaveBeenCalled();
    // The meter is a separate menu-bar window now. Nothing renders it over
    // the app, so no dialog may appear here at all.
    expect(container.querySelector('[role="dialog"][aria-label="Usage meter"]')).toBeNull();
    onTray.mockRestore();
    reveal.mockRestore();
    refresh.mockRestore();
  });


  it("cancels new orchestrator setup without creating a session", async () => {
    await mountApp();
    await openFromLauncher("Projects");
    const create = vi.spyOn(bridgeApi, "createWorkspaceSession");
    const open = () => click([...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "New agent")!);
    await open();
    expect(container.querySelector('[aria-labelledby="orchestrator-create-title"]')).not.toBeNull();
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Cancel new orchestrator"]')!);
    expect(create).not.toHaveBeenCalled();
    await open();
    await key({ key: "Escape" });
    expect(create).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-labelledby="orchestrator-create-title"]:not([aria-hidden="true"])')).toBeNull();
    create.mockRestore();
  });

  it("keeps the conversation and an open pane on screen together, with the composer usable", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");

    const toolbar = container.querySelector("h1")!.parentElement!;
    expect(toolbar.querySelector('[role="tablist"]')).toBeNull();
    const toggle = dockToggle()!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[role="tablist"][aria-label="Dock panes"]')).not.toBeNull();
    expect(container.querySelector("[data-testid='changes-branch']")).not.toBeNull();
    expect(composer()).not.toBeNull();
    expect(composer()!.disabled).toBe(false);
  });

  // A double click on empty canvas must not paint a highlight across labels
  // and the composer placeholder. New chrome inherits this by default.
  it("makes chrome non-selectable at the shell root, and keeps the composer selectable", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const shell = container.querySelector(".u-app-shell");
    expect(shell).not.toBeNull();
    expect(shell!.classList.contains("select-none")).toBe(true);
    const field = composer();
    expect(field).not.toBeNull();
    expect(field!.closest(".select-none, .select-text")?.classList.contains("select-text")).toBe(true);
  });

  it("keys dock state to the workspace", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("true");

    await openWorkspaceSession("1 file");
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");

    await openWorkspaceSession("2 files");
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("true");
  });

  it("dims repo panes in a direct chat and explains why", async () => {
    await mountApp();
    await act(async () => {
      await bridgeApi.createChat("codex", null, "Scratch questions");
    });
    await settle();
    const scratch = chatRows().find(row => (row.dataset.tip ?? "").includes("Scratch questions"))!;
    await click(scratch);

    await key({ ...chord, code: "Digit1", key: "1" });
    expect(container.textContent).toContain("Changes needs a repository.");
    expect(container.querySelector("[data-testid='changes-branch']")).toBeNull();
  });

  // Contract: testing/feat-soft-graphite.md. The Overview card holds the
  // panes while the dock is shut, and the toggle swaps the two.
  it("swaps the Overview card for the dock, and brings a hidden card back", async () => {
    localStorage.removeItem("bridge.dock.overview");
    await mountApp();
    await openWorkspaceSession("2 files");
    const overview = () => container.querySelector('nav[aria-label="Overview"]');
    expect(overview()).not.toBeNull();
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");

    await click(dockToggle()!);
    expect(overview()).toBeNull();
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("true");
    await click(dockToggle()!);
    expect(overview()).not.toBeNull();

    await click(overview()!.querySelector('button[aria-label="Hide overview"]')!);
    expect(overview()).toBeNull();
    expect(localStorage.getItem("bridge.dock.overview")).toBe("hidden");
    await click(dockToggle()!);
    expect(overview()).not.toBeNull();
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");

    await click([...overview()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "Terminal")!);
    expect(overview()).toBeNull();
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("true");
  });

  it("conceals the dock in fullscreen without destroying it", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    const bodyBefore = container.querySelector('aside[aria-label="Dock"] .h-full > *');
    expect(bodyBefore).not.toBeNull();

    await key({ ...chord, key: "f" });
    expect(dockAside()!.classList.contains("hidden")).toBe(true);
    expect(container.querySelector('aside[aria-label="Dock"] .h-full > *')).toBe(bodyBefore);

    await key({ ...chord, key: "f" });
    expect(dockAside()!.classList.contains("hidden")).toBe(false);
  });

  it("renders the open dock as a sheet below the split threshold", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    expect(container.querySelector('[aria-label="Resize dock"]')).not.toBeNull();

    // A wider window would narrow the sidebar and keep the split.
    const wide = window.innerWidth;
    onTestFinished(() => { window.innerWidth = wide; });
    window.innerWidth = SPLIT_VIEWPORT_WIDTH - 1;
    act(() => { window.dispatchEvent(new Event("resize")); });
    fireSectionWidth(600);
    expect(container.querySelector('[aria-label="Resize dock"]')).toBeNull();
    const scrim = container.querySelector<HTMLButtonElement>("button.bg-scrim")!;
    expect(scrim.getAttribute("aria-label")).toBe("Close dock");
    await click(scrim);
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");
  });

  it("answers the dock chords", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");

    await key({ ...chord, code: "Enter", key: "Enter" });
    expect(container.querySelector('button[aria-label="Restore dock"]')).toBeNull();

    await key({ ...chord, code: "Digit0", key: "0" });
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("true");

    await key({ ...chord, code: "Digit2", key: "2" });
    const codeTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Files")!;
    expect(codeTab.getAttribute("aria-selected")).toBe("true");

    await key({ ...chord, code: "Enter", key: "Enter" });
    expect(container.querySelector('button[aria-label="Restore dock"]')).not.toBeNull();
    await key({ ...chord, code: "Enter", key: "Enter" });
    expect(container.querySelector('button[aria-label="Expand dock"]')).not.toBeNull();

    await key({ ...chord, code: "Digit0", key: "0" });
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");
  });

  // Contract: testing/feat-dock-changes.md §5.
  it("quotes a file and a hunk from the diff into the composer", async () => {
    await mountApp();
    // policy.rs is one of demo-2's own changes in the browser mock.
    await openWorkspaceSession("1 file");
    await key({ ...chord, code: "Digit1", key: "1" });
    await settle(3);

    const dock = dockAside()!;
    await click(dock.querySelector('button[aria-label="Reference src-tauri/bridge-core/src/policy.rs in the composer"]')!);
    const textarea = composer()!;
    expect(textarea.value).toContain("@src-tauri/bridge-core/src/policy.rs");
    expect(document.activeElement).toBe(textarea);

    // Scoped to the pane: the strip's + button is a collapsed control too.
    await click(dock.querySelector('[role="tabpanel"][aria-label="Changes"] button[aria-expanded="false"][aria-label^="src-tauri/bridge-core/src/policy.rs"]')!);
    await settle(2);
    await click(dock.querySelector('button[aria-label="Reference lines 10-30 in the composer"]')!);
    expect(textarea.value).toMatch(/lines 10-30 $/);
  });

  it("opens a file from the diff in Files", async () => {
    await mountApp();
    // policy.rs is one of demo-2's own changes in the browser mock.
    await openWorkspaceSession("1 file");
    await key({ ...chord, code: "Digit1", key: "1" });
    await settle(3);

    await click(dockAside()!.querySelector('button[aria-label="Open src-tauri/bridge-core/src/policy.rs in Files"]')!);
    await settle(4);
    const codeTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Files")!;
    expect(codeTab.getAttribute("aria-selected")).toBe("true");
    expect([...container.querySelectorAll("button[data-tip]")].some(node => node.getAttribute("data-tip") === "src-tauri/bridge-core/src/policy.rs")).toBe(true);
  });

  // Review fix: ⌘P in the launcher pins; it must not also reach the Code
  // pane's window listener and open its file palette underneath.
  it("pins from the launcher without opening the Files pane's Open file dialog", async () => {
    resetMockApps();
    resetAppsStore();
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit2", key: "2" });
    await settle(3);
    const codeTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Files")!;
    expect(codeTab.getAttribute("aria-selected"), "the Files pane is open").toBe("true");

    await key({ key: "k", metaKey: true });
    const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Search apps and chats"]')!;
    expect(input, "the launcher is open").not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "notes"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true, cancelable: true })); });
    await settle(2);

    expect(pinsOf((await bridgeApi.listApps()).apps)).toEqual(["notes"]);
    expect(document.body.querySelector('[aria-label="Open file"]')).toBeNull();
    resetMockApps();
    resetAppsStore();
  });

  // Contract: testing/feat-apps-pin-controls.md §Integration.
  it("pins from a launcher tile's button and unpins from the sidebar", async () => {
    resetMockApps();
    resetAppsStore();
    await mountApp();
    await key({ key: "k", metaKey: true });
    await click(document.body.querySelector<HTMLButtonElement>('button[aria-label="Pin Pulls to the sidebar"]')!);
    await settle(2);
    expect(document.body.querySelector('input[aria-label="Search apps and chats"]'), "the launcher stays open").not.toBeNull();
    expect(pinsOf((await bridgeApi.listApps()).apps)).toEqual(["pulls"]);
    await key({ key: "Escape" });
    await settle(2);
    const nav = () => container.querySelector('nav[aria-label="Main navigation"]')!;
    expect(nav().querySelector('button[aria-label="Pulls"]'), "the pin is in the sidebar").not.toBeNull();

    await click(nav().querySelector<HTMLButtonElement>('button[aria-label="Unpin Pulls"]')!);
    await settle(2);
    expect(pinsOf((await bridgeApi.listApps()).apps)).toEqual([]);
    expect(nav().querySelector('button[aria-label="Pulls"]')).toBeNull();
    resetMockApps();
    resetAppsStore();
  });

  // Contract: testing/feat-dock-code.md §4.
  it("turns a sent mention into a live link back into the editor", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");

    const textarea = composer()!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(textarea, "please recheck @src/App.tsx before merging");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle(6);

    const mention = container.querySelector<HTMLButtonElement>('button[aria-label="Open src/App.tsx in Files"]');
    expect(mention).not.toBeNull();
    await click(mention!);
    await settle(4);
    const codeTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Files")!;
    expect(codeTab.getAttribute("aria-selected")).toBe("true");
    expect([...container.querySelectorAll("button[data-tip]")].some(node => node.getAttribute("data-tip") === "src/App.tsx")).toBe(true);
  });

  // Contract: testing/feat-t3-inspired-chat-ui.md §H.
  it("lists @ files name first, marks the ones this chat changed, and inserts the picked path unchanged", async () => {
    // jsdom has no scrollIntoView; the menu keeps its active row in view with it.
    const scrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = () => undefined;
    onTestFinished(() => { Element.prototype.scrollIntoView = scrollIntoView; });
    await mountApp();
    await openWorkspaceSession("2 files");

    const textarea = composer()!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(textarea, "check @to");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle(2);

    const listbox = container.querySelector<HTMLElement>("#file-mention-listbox")!;
    expect(listbox.textContent).toContain("matching “to”");
    expect(textarea.getAttribute("aria-controls")).toBe("file-mention-listbox");
    // The mock chat edited src/auth/tokenStore.ts in its stored history.
    const option = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')].find(row => row.dataset.tip === "src/auth/tokenStore.ts")!;
    expect(option.querySelector("[data-mention-name]")!.textContent).toBe("tokenStore.ts");
    expect([...option.querySelectorAll("[data-mention-name] mark")].map(mark => mark.textContent)).toEqual(["to"]);
    expect(option.querySelector("[data-mention-folder]")!.textContent).toBe("src/auth");
    expect(option.querySelector("[data-mention-change]")!.textContent).toBe("M");
    expect(listbox.textContent).toContain("changed in this chat");
    expect(listbox.lastElementChild!.textContent).toBe("↵Insert#agents/commands$provider");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle(1);
    expect(composer()!.value).toBe("check @src/auth/tokenStore.ts ");
    expect(container.querySelector("#file-mention-listbox")).toBeNull();
  });

  // Contract: testing/feat-dock-transcript.md §4.
  it("opens the transcript with the session's replayed events, in repo sessions and direct chats", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit5", key: "5" });
    await settle(3);
    expect(container.textContent).toContain("tool.started");

    await act(async () => {
      await bridgeApi.createChat("codex", null, "Transcript scratch");
    });
    await settle();
    const scratch = chatRows().find(row => (row.dataset.tip ?? "").includes("Transcript scratch"))!;
    await click(scratch);
    await key({ ...chord, code: "Digit5", key: "5" });
    await settle(2);
    expect(dockAside()!.textContent).not.toContain("needs a repository");
    expect(dockAside()!.textContent).toContain("events");
  });

  it("reveals a forest entry into the conversation", async () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push((this as HTMLElement).id);
    };
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit5", key: "5" });
    await settle(3);
    const entriesTab = [...dockAside()!.querySelectorAll("button")].find(button => button.textContent === "entries")!;
    await click(entriesTab);
    const reveal = dockAside()!.querySelector<HTMLButtonElement>('button[aria-label^="Reveal entry"]')!;
    const entryId = reveal.getAttribute("aria-label")!.match(/^Reveal entry (\S+) /)![1];
    await click(reveal);
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(scrolled).toContain(`forest-entry-${entryId}`);
  });

  it("serves per-session slices from the mock replay", async () => {
    const all = await bridgeApi.replaySessionEvents("session-1", 0, undefined, false);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every(event => event.sessionId === "session-1")).toBe(true);
    expect([...all].sort((a, b) => a.sequence - b.sequence)).toEqual(all);

    const tail = await bridgeApi.replaySessionEvents("session-1", 0, 1, true);
    expect(tail).toHaveLength(1);
    expect(tail[0].sequence).toBe(all[all.length - 1].sequence);

    const after = await bridgeApi.replaySessionEvents("session-1", all[0].sequence, undefined, false);
    expect(after.every(event => event.sequence > all[0].sequence)).toBe(true);
  });

  // Contract: testing/feat-dock-browser.md §3.
  it("opens the browser pane from the toolbar menu and keeps it across pane switches", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(container.querySelector('button[aria-label="Session actions"]')!);
    const item = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')].find(node => node.textContent?.includes("Browser"))!;
    await click(item);
    await settle(2);

    const browserTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Browser")!;
    expect(browserTab.getAttribute("aria-selected")).toBe("true");

    // The checkbox closes what it opened: a second activation collapses the dock.
    await click(container.querySelector('button[aria-label="Session actions"]')!);
    const again = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')].find(node => node.textContent?.includes("Browser"))!;
    await click(again);
    await settle(2);
    expect(dockToggle()!.getAttribute("aria-pressed")).toBe("false");
    await click(dockToggle()!);
    // Browser page state and its engine host survive dock pane switches.
    const surface = () => dockAside()!.querySelector("[data-browser-viewport]");
    const before = surface();
    expect(before).toBeTruthy();

    await key({ ...chord, code: "Digit1", key: "1" });
    expect(surface()).toBe(before);
  });

  it("gives direct chats a browser pane, not an excuse", async () => {
    await mountApp();
    await act(async () => {
      await bridgeApi.createChat("codex", null, "Browser scratch");
    });
    await settle();
    await click(chatRows().find(row => (row.dataset.tip ?? "").includes("Browser scratch"))!);
    await key({ ...chord, code: "Digit4", key: "4" });
    await settle(2);
    expect(dockAside()!.textContent).not.toContain("needs a repository");
    expect(dockAside()!.textContent).toContain("New browser tab");
    expect(dockAside()!.querySelector('[aria-label="Browser pages"]')).not.toBeNull();
  });

  // Contract: testing/feat-plain-browser-only.md. Browser clones are off.
  it("shows the plain browser in the Browser pane and keeps it across pane switches", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(container.querySelector('button[aria-label="Session actions"]')!);
    const item = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')].find(node => node.textContent?.startsWith("Browser"))!;
    await click(item);
    await settle(2);

    const browserTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Browser")!;
    expect(browserTab.getAttribute("aria-selected")).toBe("true");
    const pages = () => dockAside()!.querySelector('[aria-label="Browser pages"]');
    const before = pages();
    expect(before).not.toBeNull();
    expect(dockAside()!.querySelector("[data-clone-viewport]")).toBeNull();
    expect(dockAside()!.querySelector('button[aria-label="Open a throwaway copy of a site"]')).toBeNull();

    await key({ ...chord, code: "Digit1", key: "1" });
    expect(pages()).toBe(before);
    await key({ ...chord, code: "Digit4", key: "4" });
    expect(pages()).toBe(before);
    expect(dockAside()!.querySelector("[data-clone-viewport]")).toBeNull();
  });

  it("gives direct chats the same plain Browser pane", async () => {
    await mountApp();
    await act(async () => {
      await bridgeApi.createChat("codex", null, "Browser scratch");
    });
    await settle();
    await click(chatRows().find(row => (row.dataset.tip ?? "").includes("Browser scratch"))!);
    await key({ ...chord, code: "Digit4", key: "4" });
    await settle(2);
    expect(dockAside()!.textContent).not.toContain("needs a repository");
    expect(dockAside()!.querySelector('[aria-label="Browser pages"]')).not.toBeNull();
    expect(dockAside()!.querySelector("[data-clone-viewport]")).toBeNull();
  });

  it("never marks the Browser tab for attention and mounts no clone request card", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    await key({ ...chord, code: "Digit4", key: "4" });
    await settle(3);
    await key({ ...chord, code: "Digit1", key: "1" });
    expect(container.querySelector('[data-testid="dock-alert-browser"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/throwaway|browser clone|Browser copies/i);
  });

  // Contract: testing/feat-dock-terminal.md §4.
  it("opens the multi-shell terminal pane on the third chord", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit3", key: "3" });
    await settle(4);
    if (!dockAside()!.querySelector('button[aria-label="New shell"]')) {
      const html = dockAside()!.innerHTML;
      const at = html.indexOf("min-h-0 flex-1");
      console.log("PANE HTML:", html.slice(at, at + 700));
    }
    expect(dockAside()!.querySelector('button[aria-label="New shell"]')).not.toBeNull();
    expect(dockAside()!.textContent).toContain("lines scrollback");
  });

  // Contract: testing/feat-dock-tasks.md §4.
  it("opens the agents pane on the sixth chord with only what is running", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit6", key: "6" });
    await settle(3);
    const dock = dockAside()!;
    expect(dock.textContent).toContain(agentName("session-1w"));
    expect(dock.textContent).toContain("Implementation");
    expect(dock.textContent).toContain("Refactor the auth module to use the new token store");
    // The lineage writes states in sentence case.
    expect(dock.textContent).toContain("Working");
    // The finished verification worker is the chat's history, not a running agent.
    expect(dock.textContent).not.toContain("Verification");
    expect(dock.textContent).toContain("Update the auth serializer");
    expect(dock.textContent).toContain("owned_path_conflict");
  });

  it("carries the running count on the agents descriptor before the pane ever mounts", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    const agentsTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Agents")!;
    expect(agentsTab.textContent).toContain("1");
  });

  it("counts an open shell on the Terminal tab and never as an agent", async () => {
    await mountApp();
    await click(chatRows().find(row => row.textContent?.includes("Write the event ledger migration"))!);
    await key({ ...chord, code: "Digit3", key: "3" });
    await settle(4);
    const tab = (label: string) => dockAside()!.querySelector(`[role="tab"][aria-label="${label}"]`)!;
    expect(tab("Terminal").textContent).toMatch(/1$/);
    await key({ ...chord, code: "Digit6", key: "6" });
    await settle(3);
    expect(tab("Terminal").textContent).toMatch(/1$/);
    expect(tab("Agents").textContent).not.toMatch(/\d/);
    expect(dockAside()!.textContent).toContain("No agents running");
    expect(dockAside()!.textContent).not.toMatch(/shells? running/);
  });

  it("mounts the context ring beside a worker's steer composer", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(dockToggle()!);
    await key({ ...chord, code: "Digit6", key: "6" });
    await settle(3);
    // A row opens the worker's chat in the pane; its own session is one more
    // click from there.
    await click(dockAside()!.querySelector<HTMLButtonElement>(`button[aria-label="View ${agentName("session-1w")}"]`)!);
    expect(dockAside()!.querySelector('[role="region"][aria-label="Agent Refactor the auth module to use the new token store"]')).not.toBeNull();
    await click(dockAside()!.querySelector<HTMLButtonElement>('button[aria-label="Open session"]')!);

    expect(container.querySelector("h1")!.textContent).toContain("Refactor the auth module");
    expect(container.textContent).toContain("This is a background worker");
    expect(container.querySelector('[aria-label^="Context window"]')).not.toBeNull();
  });

  it("keeps a full-page harness child view read-only instead of offering a worker steer", async () => {
    const real = await bridgeApi.state();
    const spy = vi.spyOn(bridgeApi,"state").mockResolvedValue({ ...real, sessions: real.sessions.map(item => item.id === "session-1w" ? { ...item, kind: "harness_subagent" } : item) });
    try {
      await mountApp();
      await openWorkspaceSession("2 files");
      await click(dockToggle()!);
      await key({ ...chord, code: "Digit6", key: "6" });
      await settle(3);
      await click(dockAside()!.querySelector<HTMLButtonElement>(`button[aria-label="View ${agentName("session-1w")}"]`)!);
      await click(dockAside()!.querySelector<HTMLButtonElement>('button[aria-label="Open session"]')!);
      expect(container.textContent).toContain("Not a Bridge worker.");
      expect(container.textContent).not.toContain("This is a background worker.");
      expect(container.querySelector("textarea")).toBeNull();
    } finally { spy.mockRestore(); }
  });

  it("offers Stop on a full-page harness child that is waiting for an approval", async () => {
    const real = await bridgeApi.state();
    // A Claude child carries no turn id, so waiting is its only live signal.
    const spy = vi.spyOn(bridgeApi,"state").mockResolvedValue({ ...real, sessions: real.sessions.map(item => item.id === "session-1w" ? { ...item, kind: "harness_subagent", status: "waiting", activeTurnId: null } : item) });
    const stop = vi.spyOn(bridgeApi,"stopSession").mockResolvedValue(real);
    try {
      await mountApp();
      await openWorkspaceSession("2 files");
      await click(dockToggle()!);
      await key({ ...chord, code: "Digit6", key: "6" });
      await settle(3);
      await click(dockAside()!.querySelector<HTMLButtonElement>(`button[aria-label="View ${agentName("session-1w")}"]`)!);
      await click(dockAside()!.querySelector<HTMLButtonElement>('button[aria-label="Open session"]')!);
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Stop subagent");
      expect(button).toBeDefined();
      await click(button!);
      expect(stop).toHaveBeenCalledWith("session-1w");
    } finally { spy.mockRestore(); stop.mockRestore(); }
  });

  it("the parent composer Stop preserves harness subagents", async () => {
    const real=await bridgeApi.state();
    const state=vi.spyOn(bridgeApi,"state").mockResolvedValue({ ...real,sessions:real.sessions.map(item=>item.id==="session-1w"?{...item,kind:"harness_subagent"}:item) });
    const stop=vi.spyOn(bridgeApi,"stopSession").mockResolvedValue(real);
    const interrupt=vi.spyOn(bridgeApi,"interruptTurn").mockResolvedValue();
    try {
      await mountApp();await openWorkspaceSession("2 files");
      await click(container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!);
      expect(interrupt).toHaveBeenCalledWith("session-1");
      expect(stop).not.toHaveBeenCalledWith("session-1w");
    } finally {state.mockRestore();stop.mockRestore();interrupt.mockRestore();}
  });

  it("keeps the usage dot out of the title bar", async () => {
    await mountApp();
    expect(container.querySelector("header")).not.toBeNull();
    expect(container.querySelector('header [aria-label^="Open usage"]')).toBeNull();
  });

  it("puts the context ring in the composer and the usage dot in the sidebar rail", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const ring = container.querySelector<HTMLButtonElement>('[data-composer-frame] [aria-label^="Context window"]');
    expect(ring).not.toBeNull();
    expect(container.querySelector('[data-composer-frame] [aria-label^="Open usage"]')).toBeNull();
    const dot = container.querySelector<HTMLButtonElement>('[aria-label^="Open usage"]');
    expect(dot).not.toBeNull();
    expect(dot!.getAttribute("aria-controls")).toBe("usage-dot-panel");
    expect(dot!.closest("[data-composer-frame]")).toBeNull();
  });

  it("opens the Context lens as a modal from the composer ring, not in the dock", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await click(container.querySelector<HTMLButtonElement>('[data-composer-frame] [aria-label^="Context window"]')!);
    await settle(3);
    const lens = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Context lens"]');
    expect(lens).not.toBeNull();
    expect(lens!.querySelector('[aria-label="Context pressure"]')).not.toBeNull();
    expect([...container.querySelectorAll('[role="tab"]')].find(tab => tab.getAttribute("aria-label") === "Context")).toBeUndefined();
    await click(lens!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!);
    // The dialog unmounts after its exit animation frame, which a loaded
    // runner can push past a few event-loop turns.
    for (let round = 0; round < 100 && document.body.querySelector('[role="dialog"][aria-label="Context lens"]'); round++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    }
    expect(document.body.querySelector('[role="dialog"][aria-label="Context lens"]')).toBeNull();
  });

  it("lets Escape restore an expanded pane before it leaves fullscreen", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await key({ ...chord, code: "Digit0", key: "0" });
    await key({ ...chord, code: "Enter", key: "Enter" });
    expect(container.querySelector('button[aria-label="Restore dock"]')).not.toBeNull();

    await key({ ...chord, key: "f" });
    // Fullscreen chrome is signalled on the shell root now, not toolbar padding.
    const shell = () => container.querySelector("[data-fullscreen]");
    expect(shell()).not.toBeNull();

    // The dock is concealed in fullscreen, so the restore is observed through
    // the persisted layout: the first Escape lands on the expand, not fullscreen.
    await key({ key: "Escape" });
    expect(JSON.parse(localStorage.getItem("bridge.dock.v1.demo-1")!).expanded).toBe(false);
    expect(shell()).not.toBeNull();

    await key({ key: "Escape" });
    expect(shell()).toBeNull();
  });

  // Contract: testing/feat-360-session-shell-cold-start.md §Part 1.
  // AppTitleBar is the only <header> in the flush/no-brand form the shell
  // mounts it in; other components (worker cards, plan cards, …) also render
  // a bare <header>, so this pins on the flush-specific class instead.
  const appTitleBar = () => container.querySelector('header[data-tauri-drag-region="deep"]');

  it("collapses to one chrome row on the session view — no second AppTitleBar strip", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    expect(appTitleBar()).toBeNull();
    expect(container.querySelector('button[aria-label="Toggle dock"]')).not.toBeNull();
  });

  it("carries the model picker only in the composer, not the toolbar", async () => {
    await mountApp();
    // policy.rs is one of demo-2's own changes in the browser mock.
    await openWorkspaceSession("1 file");
    // The toolbar no longer duplicates the composer's model control; the sole
    // picker lives below and opens upward, into the view.
    const pickers = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label*="model:"]')];
    expect(pickers).toHaveLength(1);
    await click(pickers[0]);
    const panel = container.querySelector<HTMLElement>(".u-glass-popover")!;
    expect(panel).not.toBeNull();
    expect(panel.className).toContain("bottom-full");
  });

  // Contract: testing/feat-aside-chat.md. A `$harness` shortcut typed inside
  // an open chat is a delegation, not a navigation: the aside floats over the
  // conversation, which stays selected and untouched underneath.
  it("opens a $harness shortcut as an aside over the current chat", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const titleBefore = container.querySelector("h1")!.textContent;
    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "$claude is the plan sound?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle(4);
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]')!;
    expect(aside).not.toBeNull();
    expect(aside.textContent).toContain("is the plan sound?");
    // The chat underneath never moved.
    expect(container.querySelector("h1")!.textContent).toBe(titleBefore);

    // Promote: the aside becomes the active chat and the panel goes away.
    const promote = [...aside.querySelectorAll("button")].find(button => button.textContent?.includes("Open as chat"))!;
    await click(promote);
    expect(document.body.querySelector('div[role="dialog"][aria-label^="Aside"]')).toBeNull();
    // The browser mock has no native title resolver. Keep its placeholder rather
    // than treating the full first message as an explicitly chosen chat name.
    expect(container.querySelector("h1")!.textContent).toBe("New aside");
  });

  it("rejects an unknown $harness inside a chat and preserves the draft", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const box = composer()!;
    const createAside = vi.spyOn(bridgeApi, "createAsideChat");
    const prepareTurn = vi.spyOn(bridgeApi, "prepareTurn");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "$hanress review this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle(2);

    expect(box.value).toBe("$hanress review this");
    const alert = [...container.querySelectorAll('[role="alert"]')]
      .find(element => element.textContent?.includes("Unknown harness $hanress"));
    expect(alert?.textContent).toContain("Available harnesses:");
    expect(createAside).not.toHaveBeenCalled();
    expect(prepareTurn).not.toHaveBeenCalled();
    createAside.mockRestore();
    prepareTurn.mockRestore();
  });

  // Contract: testing/fix-side-chat-model.md. A side chat begins on a resolved
  // model, not the bare adapter default. Opened from a Claude chat, a $codex
  // aside must start on Codex's Standard model (GPT Terra), where the old code
  // used Codex's Fast defaultModel (GPT Luna).
  it("begins a $codex side chat on the Standard model, not the Fast default", async () => {
    await mountApp();
    // Re-query the composer each time: the welcome textarea unmounts once the
    // first shortcut opens a session and a fresh session composer takes over.
    const type = async (text: string) => {
      const box = composer()!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      await settle(4);
    };
    // A Claude chat to consult from, then a Codex side chat over it.
    await type("$claude review the plan");
    const createSpy = vi.spyOn(bridgeApi, "createAsideChat");
    await type("$codex sanity check");
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Codex"]');
    expect(aside).not.toBeNull();
    // The prompt is conversation content, not a permanent user-chosen title.
    expect(createSpy).toHaveBeenCalledWith(expect.any(String), "codex", "gpt-5.6-terra", null);
  });

  // Contract: testing/fix-side-chat-model.md. The header picker switches the
  // side chat's own model through update_chat_model, never the chat underneath.
  it("switches the side chat's model through update_chat_model on the aside session", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "$claude is the plan sound?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(8);
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]')!;
    const pill = aside.querySelector<HTMLButtonElement>('[aria-label^="Aside model:"]')!;
    expect(pill).not.toBeNull();
    const updateSpy = vi.spyOn(bridgeApi, "updateChatModel");
    await click(pill);
    const opus = [...aside.querySelectorAll("button")].find(button => button.textContent?.includes("Opus"))!;
    await click(opus);
    const asideId = updateSpy.mock.calls[0]?.[0];
    expect(updateSpy).toHaveBeenCalledWith(asideId, "claude", "opus", undefined, "claude");
    expect(asideId).not.toBe("session-1");
  });

  // Contract: the /btw side chat. The command is Bridge's, not a turn for the
  // open chat: the question opens beside this conversation with its context,
  // the chat underneath keeps its selection, its forest, and its composer —
  // and the turn is delivered to the aside session, never to the parent.
  it("opens /btw as a side chat that reads the parent and never writes to it", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const titleBefore = container.querySelector("h1")!.textContent;
    const createSpy = vi.spyOn(bridgeApi, "createAsideChat");
    const submitSpy = vi.spyOn(bridgeApi, "submitInput");
    const type = async (text: string) => {
      const box = composer()!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      await settle(4);
    };
    await type("/btw is the plan sound?");
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]');
    expect(aside).not.toBeNull();
    expect(aside!.textContent).toContain("is the plan sound?");
    // The parent chat never moved and its composer is clean.
    expect(container.querySelector("h1")!.textContent).toBe(titleBefore);
    expect(composer()!.value).toBe("");
    // The turn went to the aside session, never to the consulted chat.
    const sourceId = createSpy.mock.calls[0]?.[0];
    expect(sourceId).toBeTruthy();
    expect(submitSpy).toHaveBeenCalled();
    for (const call of submitSpy.mock.calls) expect(call[0]).not.toBe(sourceId);
  });

  it("treats /side as the same side-chat command", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "/side what did we pick?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(4);
    expect(document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]')).not.toBeNull();
    expect(composer()!.value).toBe("");
  });

  it("answers a bare /btw with guidance instead of opening an empty aside", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const box = composer()!;
    // A refused ask costs nothing: the image stays on the composer with the
    // draft, because it was never handed to an aside.
    const file = new File(["fake-image-bytes"], "refused.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
    });
    await act(async () => { box.dispatchEvent(pasteEvent); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "/btw");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Discovery owns the first Enter. Dismiss it to submit the bare command.
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(4);
    expect(document.body.querySelector('div[role="dialog"][aria-label^="Aside"]')).toBeNull();
    expect(container.textContent).toContain("Ask a side question");
    // The draft and its attachment survive the refusal for the retry.
    expect(box.value).toBe("/btw");
    expect(container.querySelectorAll("img").length).toBeGreaterThan(0);
  });

  // Contract: selection opens a side chat. Selecting prose in the transcript
  // raises "Ask in side chat"; clicking it opens the side chat with the
  // excerpt quoted as its first message — the parent conversation untouched.
  it("offers Ask in side chat on a transcript selection and quotes the excerpt", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    // Earlier cases leave this a new chat, whose transcript is only its
    // greeting now that the session-start marker draws no card. Send one
    // message so there is transcript prose to select.
    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "Explain the session supervisor");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(4);
    const transcript = container.querySelector<HTMLElement>("[data-conversation-content]");
    const selectable = transcript?.querySelector<HTMLElement>("[id^='forest-entry-']")
      ?? [...(transcript?.querySelectorAll<HTMLElement>("[class*='max-w-[85%]'], p") ?? [])].find(node => (node.textContent ?? "").trim().length > 3);
    expect(selectable).toBeTruthy();
    const range = document.createRange();
    range.selectNodeContents(selectable!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
    await settle(2);
    const ask = [...document.body.querySelectorAll<HTMLButtonElement>("[data-selection-actions] button")].find(button => button.textContent === "Ask in side chat");
    expect(ask).toBeTruthy();
    await click(ask!);
    await settle(4);
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label^="Aside with"]')!;
    expect(aside).not.toBeNull();
    const expectedQuote = (selectable!.textContent ?? "").trim();
    expect(aside.textContent).toContain(expectedQuote);
    // The selection is spent and the bar gone.
    expect(window.getSelection()!.isCollapsed).toBe(true);
    expect(document.body.querySelector("[data-selection-actions]")).toBeNull();
  });

  // The bar speaks only for its own transcript: the parent conversation stays
  // mounted under an aside panel, and the chrome carries selectable text of
  // its own, so a selection anchored outside the transcript must not raise it.
  it("offers nothing for selections outside the transcript", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const title = [...container.querySelectorAll("h1, h2")].find(node => (node.textContent ?? "").trim().length > 3);
    expect(title).toBeTruthy();
    const range = document.createRange();
    range.selectNodeContents(title!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
    await settle(2);
    expect(document.body.querySelector("[data-selection-actions]")).toBeNull();
  });

  // An image on the composer is not stranded by the side-chat command: the
  // attachments ride along as the aside's first-message attachments — the same
  // delivery the aside's own composer uses — and the parent composer is left
  // clean.
  it("carries composer attachments with the /btw side chat's first message", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    const box = composer()!;
    const file = new File(["fake-image-bytes"], "side.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
    });
    await act(async () => { box.dispatchEvent(pasteEvent); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const submitSpy = vi.spyOn(bridgeApi, "submitInput");
    const createSpy = vi.spyOn(bridgeApi, "createAsideChat");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "/btw what does this screenshot break?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(6);
    const aside = document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]')!;
    expect(aside).not.toBeNull();
    expect(aside.textContent).toContain("what does this screenshot break?");
    const sourceId = createSpy.mock.calls[0]?.[0];
    const carried = submitSpy.mock.calls.find(([id, , attachments]) => id !== sourceId && attachments && attachments.length === 1);
    expect(carried).toBeTruthy();
    // The parent composer is clean: every rendered image lives inside the
    // aside panel (its pending bubble), none on the chat underneath.
    const outside = [...container.querySelectorAll("img")].filter(img => !aside.contains(img));
    expect(outside).toHaveLength(0);
  });

  // A review-comment jump from Pulls into a workspace with no chat: the
  // draft's first message creates the chat, and the file still opens in it.
  it("keeps a Pulls file jump through a new chat's first message", async () => {
    const real = await bridgeApi.state();
    const lonely = real.workspaces.find(workspace => workspace.id === "demo-3")!;
    vi.spyOn(bridgeApi, "state").mockResolvedValueOnce({ ...real, workspaces: [lonely], sessions: real.sessions.filter(chat => chat.workspaceId !== "demo-3") });
    const read = vi.spyOn(bridgeApi, "readWorkspaceFile");
    await mountApp();
    await openFromLauncher("Pulls");
    await settle(4);
    await click(container.querySelector<HTMLButtonElement>("section[aria-label='GitHub repository'] [data-slot='data-grid'] button")!);
    await settle(4);
    const location = [...container.querySelectorAll<HTMLButtonElement>("section[aria-label='Review threads'] button")].find(button => button.textContent?.includes("src/api.ts"))!;
    expect(location).toBeTruthy();
    await click(location);
    await settle(4);
    expect(read).not.toHaveBeenCalledWith(expect.anything(), "src/api.ts");
    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "Address the review comment");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(10);
    expect(read).toHaveBeenCalledWith(expect.anything(), "src/api.ts");
  });

  it("keeps AppTitleBar unchanged on every other view", async () => {
    await mountApp();
    await click(container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!);
    await click(document.body.querySelector<HTMLElement>('[role="option"][aria-label^="Mission Control"]')!);
    expect(appTitleBar()).not.toBeNull();
    expect(container.querySelector('button[aria-label="Toggle dock"]')).toBeNull();
  });

  it("opens every app full screen without the chat sidebar, with Home back to chats", async () => {
    await mountApp();
    const sidebarHidden = () => container.querySelector('nav[aria-label="Main navigation"]')?.closest(".hidden") != null;
    const home = () => appTitleBar()?.querySelector<HTMLButtonElement>('button[aria-label="Back to chats"]') ?? null;
    expect(sidebarHidden()).toBe(false);
    expect(home()).toBeNull();
    for (const app of ["Terminals", "Usage", "Mission Control"]) {
      await click(container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!);
      await click(launcherOption(app)!);
      await settle(2);
      expect(sidebarHidden(), app).toBe(true);
      // No drawer to open either: Home is the way out at every width.
      expect(appTitleBar()?.querySelector('button[aria-label="Open navigation"]'), app).toBeNull();
      expect(home(), app).not.toBeNull();
      await click(home()!);
      await settle(2);
      expect(sidebarHidden(), `${app} home`).toBe(false);
    }
  });

  describe("Mission Control's own sidebar", () => {
    const sidebarHidden = () => container.querySelector('nav[aria-label="Main navigation"]')?.closest(".hidden, [inert]") != null;
    const board = () => container.querySelector<HTMLElement>('main[aria-label="Mission Control"]');
    const toolbarButton = (label: string) => container.querySelector<HTMLButtonElement>(`header[data-slot="app-toolbar"] button[aria-label="${label}"]`);
    const openApp = async (name: string) => {
      // The Apps row is in the sidebar, which an app may have put away.
      await key({ key: "k", code: "KeyK", metaKey: true });
      await settle(2);
      await click(launcherOption(name)!);
      await settle(2);
    };
    const openBoard = async () => {
      await openApp("Mission Control");
      for (let round = 0; round < 100 && !board(); round++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(board()).not.toBeNull();
    };
    const commandB = () => key({ key: "b", code: "KeyB", metaKey: true });

    it("opens and closes from the toolbar, the sidebar's header and ⌘B", async () => {
      await mountApp();
      await openBoard();
      expect(sidebarHidden(), "it still opens full screen").toBe(true);

      await click(toolbarButton("Show sidebar")!);
      expect(sidebarHidden()).toBe(false);
      expect(board(), "the board stays").not.toBeNull();
      expect(toolbarButton("Back to chats"), "Home stays").not.toBeNull();
      // Above drawer width the open sidebar's header has these, so they are not drawn twice.
      expect(toolbarButton("Show sidebar")!.closest(".sm\\:hidden")).not.toBeNull();
      expect(toolbarButton("Back")!.closest(".sm\\:hidden")).not.toBeNull();

      await click(container.querySelector('aside button[aria-label="Hide sidebar"]')!);
      expect(sidebarHidden()).toBe(true);
      expect(toolbarButton("Show sidebar")!.closest(".sm\\:hidden")).toBeNull();

      await commandB();
      expect(sidebarHidden()).toBe(false);
      await commandB();
      expect(sidebarHidden()).toBe(true);
    });

    it("keeps its state apart from the chats' sidebar, and across a visit elsewhere", async () => {
      await mountApp();
      const preference = () => localStorage.getItem("bridge.sidebar.collapsed");
      await openBoard();
      expect(preference(), "a closed board sidebar is not a closed chat sidebar").toBe("0");
      await click(toolbarButton("Back to chats")!);
      expect(sidebarHidden()).toBe(false);

      // The other way round: chats without a sidebar, the board with one.
      await commandB();
      expect(sidebarHidden()).toBe(true);
      expect(preference()).toBe("1");
      await openBoard();
      await commandB();
      expect(sidebarHidden()).toBe(false);
      expect(preference()).toBe("1");
      await click(toolbarButton("Back to chats")!);
      expect(sidebarHidden()).toBe(true);
      await openBoard();
      expect(sidebarHidden(), "the board's sidebar is as it was left").toBe(false);
      await openApp("Usage");
      expect(sidebarHidden(), "another app has none").toBe(true);
      await commandB();
      expect(sidebarHidden(), "and ⌘B brings none").toBe(true);
    });

    it("takes a chat dragged from the open sidebar onto the board", async () => {
      await mountApp();
      await openBoard();
      await click(toolbarButton("Show sidebar")!);
      const onBoard = () => [...board()!.querySelectorAll<HTMLElement>("[data-session-id], [data-queue-id]")].map(tile => tile.dataset.sessionId ?? tile.dataset.queueId);
      const before = onBoard();
      const data = new Map<string, string>();
      const dataTransfer = { get types() { return [...data.keys()]; }, getData: (type: string) => data.get(type) ?? "", setData: (type: string, value: string) => data.set(type, value), effectAllowed: "none", dropEffect: "none" };
      const drag = async (target: Element, type: string) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        await act(async () => { target.dispatchEvent(event); });
      };
      let dragged: string | undefined;
      let row: Element | undefined;
      for (const candidate of container.querySelectorAll('aside [draggable="true"]')) {
        data.clear();
        await drag(candidate, "dragstart");
        dragged = data.get("application/x-bridge-sidebar-chat");
        if (dragged && !before.includes(dragged)) { row = candidate; break; }
        await drag(candidate, "dragend");
      }
      expect(row, "the mock has an idle chat in the sidebar").toBeDefined();
      await drag(board()!, "dragover");
      await drag(board()!, "drop");
      await settle(2);
      expect(onBoard()).toContain(dragged);
    });

    it("opens as a drawer in a narrow window", async () => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(width < 40rem)", media: query, addEventListener() {}, removeEventListener() {} }));
      try {
        await mountApp();
        await openBoard();
        await click(toolbarButton("Show sidebar")!);
        expect(container.querySelector('button[aria-label="Close navigation"]'), "the drawer's scrim").not.toBeNull();
        expect(sidebarHidden()).toBe(false);
        await click(container.querySelector('button[aria-label="Close navigation"]')!);
        expect(sidebarHidden()).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("gives Workflows' own toolbar the Home and history controls the title bar carried", async () => {
    await mountApp();
    const sidebarHidden = () => container.querySelector('nav[aria-label="Main navigation"]')?.closest(".hidden") != null;
    await click(container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!);
    await click(launcherOption("Workflows")!);
    let toolbar: Element | null = null;
    for (let round = 0; round < 100 && !(toolbar = container.querySelector('header[data-slot="app-toolbar"]')); round++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    }
    expect(toolbar).not.toBeNull();
    expect(sidebarHidden()).toBe(true);
    // One chrome row: the toolbar replaces the title bar instead of stacking under it.
    expect(container.querySelectorAll('header[data-tauri-drag-region="deep"]')).toHaveLength(1);
    expect(toolbar!.querySelector('button[aria-label="Open navigation"]')).toBeNull();
    const home = toolbar!.querySelector<HTMLButtonElement>('button[aria-label="Back to chats"]');
    expect(home).not.toBeNull();
    await click(home!);
    await settle(2);
    expect(sidebarHidden()).toBe(false);
  });

  it("gives Settings the sidebar's place and returns from its Back row", async () => {
    await mountApp();
    await click(container.querySelector<HTMLButtonElement>('button[aria-label^="Open settings"]')!);
    // The settings screen is a lazy chunk.
    for (let round = 0; round < 100 && !container.querySelector('nav[aria-label="Settings"]'); round++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    }
    // One navigation column: the chat sidebar steps aside for the settings rail.
    expect(container.querySelector('nav[aria-label="Settings"]')).not.toBeNull();
    expect(container.querySelector('nav[aria-label="Main navigation"]')?.closest(".hidden")).not.toBeNull();
    expect(appTitleBar()).toBeNull();
    const back = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Back to app")!;
    await click(back);
    await settle(4);
    expect(container.querySelector('nav[aria-label="Settings"]')).toBeNull();
    expect(container.querySelector('nav[aria-label="Main navigation"]')?.closest(".hidden")).toBeNull();
  });

  // #457 / #458: the screens stay in the tree, but nothing in the mounted
  // shell — rail, title bar, session chrome, or the keymap/menu table —
  // may offer a way into them. Sidebar-only tests would miss a later
  // title-bar, menu, or chord entry point.
  it("exposes Terminals while keeping the Work board out of navigation", async () => {
    await mountApp();

    await click(container.querySelector('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!);
    expect(launcherOption("Terminals")).not.toBeNull();
    expect(launcherOption("Work board")).toBeNull();
    await key({ key: "Escape" });
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle(2);
    const hiddenNav = /^Work board$/;
    const namedControls = (root: ParentNode) =>
      [...root.querySelectorAll<HTMLElement>("button, [role='menuitem'], [role='link'], a")]
        .filter(node => hiddenNav.test((node.getAttribute("aria-label") ?? node.textContent ?? "").trim()));

    expect(namedControls(container), "welcome chrome").toEqual([]);
    expect(container.querySelector("h1")?.textContent).not.toMatch(hiddenNav);

    await openWorkspaceSession("2 files");
    expect(namedControls(container), "session chrome").toEqual([]);
    expect(container.querySelector("h1")?.textContent).not.toMatch(hiddenNav);

    // The sheet and the native menu both read this table; a new chord or
    // menu item for either screen has to land here first.
    expect(SHORTCUTS.some(shortcut => /mission|work-board|workboard/i.test(shortcut.id))).toBe(false);
    expect(SHORTCUTS.some(shortcut => /Agent Fleet|Work board/i.test(shortcut.label))).toBe(false);
  });

  it("forks a message into a new session and switches to it; rewind asks first", async () => {
    await mountApp();
    // Open the demo orchestrator; its transcript carries entry-bearing
    // messages, so the hover actions exist in the DOM even before a hover
    // reveals them.
    await openWorkspaceSession("2 files");
    // The transcript projects from the fetched forest; let the effects land.
    await settle(8);
    // Earlier tests mutate the shared mock (extra orchestrators, fresh
    // forests), so find the chat whose transcript carries entry-bearing
    // messages instead of assuming demo-1 is the first open.
    let forkButton = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Fork from here");
    for (const row of chatRows()) {
      if (forkButton) break;
      await click(row);
      await settle(4);
      forkButton = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Fork from here");
    }
    expect(forkButton).toBeTruthy();
    await click(forkButton!);
    expect(container.textContent).toContain("New branch of Orchestrator from this message");
    await click([...container.querySelectorAll("button")].find(button => button.textContent?.includes("Create fork"))!);
    // The fork is created and the app switches to it: the conversation header
    // belongs to the forked session now.
    expect(container.textContent).toContain("Fork of Orchestrator");
    const rewind = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Rewind to here")!;
    expect(rewind).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click(rewind);
    expect(confirm).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("renders a pasted session reference as a chip that says history attaches on send, and removes it on ×", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await settle(6);
    const textarea = composer()!;
    await act(async () => {
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      nativeSet.call(textarea, "compare with @session:session-1");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle(8);
    expect(container.textContent).toContain("Orchestrator");
    expect(container.textContent).toContain("history attaches on send");
    expect([...container.querySelectorAll("button")].some(button => button.getAttribute("aria-label")?.startsWith("Pull "))).toBe(false);
    const remove = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Remove Orchestrator"));
    expect(remove).toBeTruthy();
    await click(remove!);
    expect(composer()!.value).toBe("compare with");
    expect(container.textContent).not.toContain("history attaches on send");
  });

  it("does not offer a mention on the Welcome screen, whose draft the sidebar cannot reach", async () => {
    await mountApp();
    await settle(4);
    const trigger = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Chat actions for"));
    expect(trigger).toBeTruthy();
    await click(trigger!);
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].map(item => item.textContent ?? "");
    expect(items.some(text => text.startsWith("Copy chat ID"))).toBe(true);
    expect(items.some(text => text.startsWith("Mention in current chat"))).toBe(false);
    await click(trigger!);
  });

  it("copies the alias and mentions a chat from the row's three-dot menu", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await settle(6);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const trigger = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Chat actions for New chat"));
    expect(trigger).toBeTruthy();
    await click(trigger!);
    const menu = document.querySelector('[role="menu"]');
    expect(menu).toBeTruthy();
    const items = [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map(item => item.textContent ?? "");
    expect(items.some(text => text.startsWith("Copy chat ID"))).toBe(true);
    expect(items.some(text => text.startsWith("Mention in current chat"))).toBe(true);
    expect(items.some(text => text.startsWith("Fork chat"))).toBe(true);
    expect(items.some(text => text.startsWith("Archive"))).toBe(true);
    await click([...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Copy chat ID"))!);
    // Mock ids are not uuids, so assert the alias shape the sidebar derives
    // rather than a hex pattern.
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0][0])).toMatch(/^brio_/);
    await click(trigger!);
    const mention = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].find(item => item.textContent?.startsWith("Mention in current chat"))!;
    await click(mention);
    await settle(8);
    expect(composer()!.value).toMatch(/^@session:brio_\S+ $/);
    expect(container.textContent).toContain("history attaches on send");
  });

  // The regression that green per-component tests hid: the chat list drops
  // every session with a `parentSessionId`, so a fork recorded as a worker
  // opened once and then became unreachable — and the rail's own breadcrumb
  // could never render. Drive it through the real App, not the component.
  it("leaves a fork reachable in the rail, with a breadcrumb back to its source", async () => {
    await mountApp();
    await openWorkspaceSession("2 files");
    await settle(8);
    let forkButton = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Fork from here");
    for (const row of chatRows()) {
      if (forkButton) break;
      await click(row);
      await settle(4);
      forkButton = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Fork from here");
    }
    expect(forkButton).toBeTruthy();
    const before = chatRows().length;
    await click(forkButton!);
    await click([...container.querySelectorAll("button")].find(button => button.textContent?.includes("Create fork"))!);
    await settle(8);
    // The rail gained the fork, and it names where it came from.
    const titles = chatRows().map(row => row.getAttribute("data-tip") ?? "");
    expect(chatRows().length).toBe(before + 1);
    expect(titles.some(title => title.includes("Fork of"))).toBe(true);
    expect(container.textContent).toContain("forked from");
    // And it is still reachable after navigating away to another chat.
    const other = chatRows().find(row => !(row.getAttribute("data-tip") ?? "").includes("Fork of"))!;
    await click(other);
    await settle(4);
    expect(chatRows().some(row => (row.getAttribute("data-tip") ?? "").includes("Fork of"))).toBe(true);
  });
});

// A new chat's harness/model is resolved by the host, so the first frames have
// no answer and possibly no provider catalog either. The pill must show the last
// confirmed choice, or say it is loading, never a fallback it is about to drop.
describe("a new chat's model before the host answers", () => {
  const LAST_DRAFT = "bridge.chat.lastDraftModel";
  let health: Awaited<ReturnType<typeof bridgeApi.health>>;

  beforeAll(async () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    // jsdom has no layout. Nothing covers the Tools chip in these tests.
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => container.querySelector('button[aria-label^="Tools:"]') });
    health = await bridgeApi.health();
  });

  beforeEach(() => {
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
    observedWidth = 1280;
  });

  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    container?.remove();
    resizeObservers.clear();
    vi.restoreAllMocks();
  });

  // Every adapter reports an empty catalog: discovery has not landed.
  const discovering = () => ({
    ...health,
    adapters: health.adapters.map(adapter => ({ ...adapter, models: [], defaultModel: null })),
  });
  const pill = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Chat model:"]');

  it("paints the last confirmed model while every catalog is empty", async () => {
    localStorage.setItem(LAST_DRAFT, JSON.stringify({ harness: "opencode", model: "opencode-go/kimi", label: "Kimi K2.5" }));
    vi.spyOn(bridgeApi, "health").mockResolvedValue(discovering());
    vi.spyOn(bridgeApi, "resolveChatSettings").mockImplementation(() => new Promise(() => {}));
    await mountApp();
    expect(pill()?.textContent).toContain("Kimi K2.5");
    expect(pill()?.textContent).not.toContain("Default");
    expect(pill()?.getAttribute("aria-busy")).toBeNull();
  });

  it("stores the host's resolution for a draft with no override", async () => {
    await mountApp();
    await settle(2);
    const stored = JSON.parse(localStorage.getItem(LAST_DRAFT) ?? "null");
    expect(stored?.harness).toBeTruthy();
    expect(stored?.model).toBeTruthy();
    // The label comes from the catalog, so the next chat can paint the name
    // before discovery lands.
    expect(stored?.label).toBeTruthy();
  });

  it("does not store a one-off pick as the next chat's default", async () => {
    await mountApp();
    await settle(2);
    const before = JSON.parse(localStorage.getItem(LAST_DRAFT) ?? "null");
    expect(pill()).not.toBeNull();
    await click(pill()!);
    const opus = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(option => option.textContent?.includes("Claude Opus"));
    expect(opus).toBeTruthy();
    await click(opus!);
    await settle(2);
    // The next chat is created from saved defaults, not from this draft's
    // override, so remembering the pick would make the pill lie.
    expect(JSON.parse(localStorage.getItem(LAST_DRAFT) ?? "null")).toEqual(before);
  });

  it("says it is loading when there is nothing confirmed and no catalog yet", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(discovering());
    vi.spyOn(bridgeApi, "resolveChatSettings").mockImplementation(() => new Promise(() => {}));
    await mountApp();
    expect(pill()?.textContent).not.toContain("Loading models");
    // The grace period: a fast local read never flashes a spinner.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
    expect(pill()?.getAttribute("data-tip")).toBe("Loading models");
    expect(pill()?.getAttribute("aria-busy")).toBe("true");
  });

  it("sends the draft tool choice inside createConfiguredChatSession and sends the first message after it", async () => {
    const readTools = bridgeApi.chatTools;
    const createChat = bridgeApi.createConfiguredChatSession;
    // A draft lists one server for whichever harness the draft resolves to.
    const drafts = vi.spyOn(bridgeApi, "chatTools").mockImplementation(async params => params.draft ? {
      harness: params.draft.harness,
      account: params.draft.account ?? null,
      choice: null,
      items: [{ kind: "server", id: "github", label: "github", group: "MCP servers", state: "on", fixedReason: null, seen: true, tokens: null }],
      sources: [{ kind: "catalog", label: "Bridge catalog", available: true, at: null, note: null }],
      selection: { revision: 0, harness: params.draft.harness, account: params.draft.account ?? null, applies: true, notAppliedReason: null },
    } : readTools(params));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession").mockImplementation(async params => {
      await gate;
      return createChat(params);
    });
    const prepare = vi.spyOn(bridgeApi, "prepareTurn");
    const submit = vi.spyOn(bridgeApi, "submitInput");
    await mountApp();
    await settle(2);

    const chip = container.querySelector<HTMLButtonElement>('button[aria-label^="Tools:"]');
    expect(chip).not.toBeNull();
    const draft = drafts.mock.calls.map(([params]) => params.draft).find(Boolean)!;
    expect(draft.harness).toBeTruthy();
    await click(chip!);
    await click(document.querySelector('[data-tool-item="github"] [role="menuitemcheckbox"]')!);
    expect(chip!.getAttribute("aria-label")).toBe("Tools: 1 left out");

    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "Plan the next step");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(4);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].toolSelection).toEqual(expect.objectContaining({ harness: draft.harness, account: draft.account ?? null, serversOff: ["github"] }));
    // The create has not returned, so the first message waits.
    expect(prepare).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();

    release();
    await settle(10);
    const created = await create.mock.results[0]!.value as Awaited<ReturnType<typeof bridgeApi.createConfiguredChatSession>>;
    expect(prepare).toHaveBeenCalledWith(created.session.id, "Plan the next step");
    expect(prepare.mock.invocationCallOrder[0]).toBeGreaterThan(create.mock.invocationCallOrder[0]!);
    const saved = await readTools({ sessionId: created.session.id });
    expect(saved.selection).toMatchObject({ revision: 1, applies: true });
    expect(saved.choice?.serversOff).toEqual(["github"]);
  });

  it("lets a draft clear a tool choice that does not fit its model", async () => {
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await mountApp();
    await settle(2);
    const chip = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Tools:"]')!;
    const pick = async (label: string) => {
      // The picker stays open after a pick that offers an effort.
      if (pill()!.getAttribute("aria-expanded") !== "true") await click(pill()!);
      await click([...container.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent?.includes(label))!);
      await settle(2);
    };
    const send = async () => {
      const box = composer()!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(box, "Plan the next step");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      await settle(4);
    };

    // Apps off in a Codex draft, then the draft moves to OpenCode before its first turn.
    await pick("GPT Luna");
    await click(chip());
    await click(document.querySelector('[data-tool-item="codex_apps"] [role="menuitemcheckbox"]')!);
    expect(chip().getAttribute("aria-label")).toBe("Tools: 1 left out");
    await click(chip());
    await pick("Big Pickle");
    expect(chip().getAttribute("aria-label")).toBe("Tools: not applied");

    // The create refuses the choice and says why.
    await send();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].toolSelection).toMatchObject({ harness: "codex", codexAppsOff: true });
    expect(document.body.textContent).toContain("The tool choice was made for Codex (own login), but the chat starts on OpenCode (own login)");

    // The panel of the OpenCode draft clears the choice, and the next create starts the chat without one.
    await click(chip());
    expect(document.querySelector('[role="menu"] [role="note"]')?.textContent).toBe("Chosen for Codex (own login), not applied");
    const clear = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(button => button.textContent === "Clear this choice");
    expect(clear, "the panel offers a way to clear the choice").toBeDefined();
    await click(clear!);
    expect(chip().getAttribute("aria-label")).toBe("Tools: all on");
    expect(document.querySelector('[role="menu"] [role="note"]')).toBeNull();
    await click(chip());
    await send();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0]).not.toHaveProperty("toolSelection");
    const created = await create.mock.results[1]!.value as Awaited<ReturnType<typeof bridgeApi.createConfiguredChatSession>>;
    expect(created.session.harness).toBe("opencode");
  });

  it("keeps a draft tool choice in view on a harness with no tool rows until the person clears it", async () => {
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await mountApp();
    await settle(2);
    const chip = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Tools:"]');
    const pick = async (label: string) => {
      if (pill()!.getAttribute("aria-expanded") !== "true") await click(pill()!);
      await click([...container.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent?.includes(label))!);
      await settle(2);
    };

    // Apps off in a Codex draft, then the draft moves to Cursor, which lists no tools.
    await pick("GPT Luna");
    await click(chip()!);
    await click(document.querySelector('[data-tool-item="codex_apps"] [role="menuitemcheckbox"]')!);
    await click(chip()!);
    await pick("Composer 2.5");
    expect(chip()?.getAttribute("aria-label")).toBe("Tools: not applied");

    await click(chip()!);
    expect(document.querySelector('[role="menu"] [role="note"]')?.textContent).toBe("Chosen for Codex (own login), not applied");
    const clear = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(button => button.textContent === "Clear this choice");
    await click(clear!);
    expect(chip()).toBeNull();

    const box = composer()!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "Plan the next step");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(4);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).not.toHaveProperty("toolSelection");
    const created = await create.mock.results[0]!.value as Awaited<ReturnType<typeof bridgeApi.createConfiguredChatSession>>;
    expect(created.session.harness).toBe("cursor");
  });
});

// The connection banner is the app's, not one screen's: it shows in the settings
// view and on the startup screen, where a refused link is otherwise a blank wait.
describe("the daemon connection banner across screens", () => {
  beforeAll(() => { vi.stubGlobal("ResizeObserver", MockResizeObserver); });
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    observedWidth = 1280;
    resetDaemonConnection();
  });
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    container?.remove();
    resizeObservers.clear();
    resetDaemonConnection();
    vi.restoreAllMocks();
  });

  it("shows in the settings view", async () => {
    await mountApp();
    await click(container.querySelector<HTMLButtonElement>('button[aria-label^="Open settings"]')!);
    for (let round = 0; round < 100 && !container.querySelector('nav[aria-label="Settings"]'); round++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    }
    expect(container.querySelector('nav[aria-label="Settings"]')).not.toBeNull();
    await act(async () => reportDaemonCallFailure("The Bridge daemon is not reachable; still reconnecting"));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Reconnecting to Bridge's background service");
  });

  it("shows a refused link on the startup screen", async () => {
    vi.spyOn(bridgeApi, "health").mockReturnValue(new Promise(() => undefined));
    await act(async () => reportWebDaemonStatus({ state: "refused", message: "no", cause: "unauthorized" }));
    await mountApp();
    expect(container.querySelector('nav[aria-label="Main navigation"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("This tab's link is no longer accepted.");
  });
});
