// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../types";
import { ComposerContextStrip } from "./ComposerContextStrip";

const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: "ws-1",
  title: "bridge-harness",
  branch: "feat/cursor-sidebar-dev",
  projectId: "proj-1",
  status: "ready",
  dirtyFiles: 0,
  ...overrides,
} as Workspace);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function mount(overrides: Partial<Parameters<typeof ComposerContextStrip>[0]> = {}) {
  const onSelectWorkspace = vi.fn();
  const onToggleWorktree = vi.fn();
  const onRequestBranches = vi.fn();
  const onSelectBranch = vi.fn();
  act(() => {
    root.render(
      <ComposerContextStrip
        workspaces={[workspace(), workspace({ id: "ws-2", title: "travel-assistance", branch: "main" })]}
        workspace={workspace()}
        worktree={false}
        locked={false}
        branches={["feat/cursor-sidebar-dev", "main"]}
        onSelectWorkspace={onSelectWorkspace}
        onRequestBranches={onRequestBranches}
        onSelectBranch={onSelectBranch}
        onToggleWorktree={onToggleWorktree}
        {...overrides}
      />,
    );
  });
  return { onSelectWorkspace, onToggleWorktree, onRequestBranches, onSelectBranch };
}

const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Project and branch"]');
const item = (text: string) => [...menu()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text)!;

describe("ComposerContextStrip", () => {
  it("names project and branch in one trigger, and Isolated only when it is on", () => {
    mount();
    expect(trigger().textContent).toBe("bridge-harness / feat/cursor-sidebar-dev");
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector('[aria-label="Chat context"]')).toBeTruthy();
    mount({ worktree: true });
    expect(trigger().textContent).toBe("bridge-harness / feat/cursor-sidebar-dev· Isolated");
    expect(trigger().getAttribute("aria-label")).toBe("Project and branch: bridge-harness / feat/cursor-sidebar-dev, isolated worktree");
  });

  it("holds project, branch and the isolated switch in its menu", () => {
    const { onSelectWorkspace, onRequestBranches, onSelectBranch, onToggleWorktree } = mount();
    act(() => trigger().click());
    expect(onRequestBranches).toHaveBeenCalledOnce();
    const radios = [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map(button => button.textContent);
    expect(radios).toEqual(["bridge-harness", "travel-assistance", "feat/cursor-sidebar-dev", "main"]);
    act(() => item("travel-assistance").click());
    expect(onSelectWorkspace).toHaveBeenCalledWith("ws-2");
    expect(menu()).toBeNull();
    act(() => trigger().click());
    act(() => item("main").click());
    expect(onSelectBranch).toHaveBeenCalledWith("main");
    act(() => trigger().click());
    const isolated = menu()!.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!;
    expect(isolated.textContent).toBe("Isolated worktree");
    expect(isolated.getAttribute("aria-checked")).toBe("false");
    act(() => isolated.click());
    expect(onToggleWorktree).toHaveBeenCalledOnce();
  });

  it("does not reselect the current project or branch", () => {
    const { onSelectWorkspace, onSelectBranch } = mount();
    act(() => trigger().click());
    act(() => item("bridge-harness").click());
    act(() => trigger().click());
    act(() => item("feat/cursor-sidebar-dev").click());
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    expect(onSelectBranch).not.toHaveBeenCalled();
  });

  it("checks Git HEAD rather than a stale stored branch name", () => {
    const { onSelectBranch } = mount({ currentBranch: "main" });
    expect(trigger().textContent).toBe("bridge-harness / main");
    act(() => trigger().click());
    act(() => item("main").click());
    expect(onSelectBranch).not.toHaveBeenCalled();
    act(() => trigger().click());
    act(() => item("feat/cursor-sidebar-dev").click());
    expect(onSelectBranch).toHaveBeenCalledWith("feat/cursor-sidebar-dev");
  });

  it("keeps the project checkout's branch while the chat uses an isolated worktree", () => {
    const { onRequestBranches } = mount({ worktree: true });
    act(() => trigger().click());
    expect(menu()!.textContent).toContain("isolated worktree");
    expect(item("feat/cursor-sidebar-dev").disabled).toBe(true);
    expect(menu()!.querySelector('[role="menuitemcheckbox"]')!.getAttribute("aria-checked")).toBe("true");
    expect(onRequestBranches).not.toHaveBeenCalled();
  });

  it("moves focus through menu items with the keyboard and restores the trigger", async () => {
    mount();
    act(() => trigger().click());
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    const items = [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(document.activeElement).toBe(items[0]);
    act(() => { items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(items[1]);
    act(() => { items[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("restores the trigger when loading branches is dismissed with Escape", async () => {
    mount({ branches: [] });
    act(() => { trigger().focus(); trigger().click(); });
    mount({ branches: [], branchBusy: true });
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("shows a started chat's mode and location as text, not as controls", () => {
    for (const [mode, label] of [["direct", "Direct"], ["orchestrator", "Orchestrator"]] as const) {
      mount({ locked: true, mode, worktree: mode === "orchestrator" });
      expect(container.querySelector("button")).toBeNull();
      expect(container.querySelector(`[data-chat-mode="${mode}"]`)?.textContent).toBe(label);
      const location = container.querySelector<HTMLElement>("[data-chat-location]")!;
      expect(location.textContent).toBe(mode === "orchestrator" ? "bridge-harness / feat/cursor-sidebar-dev· Isolated" : "bridge-harness / feat/cursor-sidebar-dev");
      expect(location.dataset.tip).toContain("fixed after the first message");
    }
  });

  it("says the context is loading rather than fixed while the chat's context loads", () => {
    mount({ locked: true, mode: "direct", lockReason: "Chat context is loading." });
    expect(container.querySelector<HTMLElement>("[data-chat-location]")!.dataset.tip).toBe("Chat context is loading.");
  });
});
