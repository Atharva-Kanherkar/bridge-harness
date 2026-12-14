// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition, Workspace } from "../types";
import { ComposerContextStrip } from "./ComposerContextStrip";
import { LookProvider } from "@/components/ui/look";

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
      <LookProvider look="chat"><ComposerContextStrip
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
      /></LookProvider>,
    );
  });
  return { onSelectWorkspace, onToggleWorktree, onRequestBranches, onSelectBranch };
}

describe("ComposerContextStrip", () => {
  it("lets the named chips shrink so a narrow column cannot push them over the dock", () => {
    mount({ onSelectAgent: vi.fn() });
    const strip = container.querySelector('[aria-label="Chat context"]')!;
    expect(strip.className).toContain("min-w-0");
    const named = [...strip.querySelectorAll("button")].filter(button => /max-w-\[(?:16|12)rem\]/.test(button.className));
    // Project, branch and agent.
    expect(named).toHaveLength(3);
    for (const chip of named) {
      expect(chip.className.split(" ")).toContain("shrink");
      expect(chip.className.split(" ")).not.toContain("shrink-0");
    }
  });

  it("shows repo, branch, worktree, and the agent chooser", () => {
    mount({ onSelectAgent: vi.fn() });
    const text = container.textContent ?? "";
    expect(text).toContain("bridge-harness");
    expect(text).toContain("feat/cursor-sidebar-dev");
    expect(text).toContain("Work on branch");
    // Without the mode choices, no agent means the orchestrator runs the chat.
    expect(text).not.toContain("No agent");
    expect(container.querySelector('[aria-label="Runs as: Orchestrator"]')?.textContent).toBe("Orchestrator");
    expect(text).not.toContain("This computer");
    expect(container.querySelector('[aria-label="Chat context"]')).toBeTruthy();
  });

  it("uses the same size on every context chip, a little apart", () => {
    mount({ onSelectAgent: vi.fn(), onToggleAutoMode: vi.fn() });
    const strip = container.querySelector('[aria-label="Chat context"]')!;
    expect(strip.className).toContain("gap-1.5");
    const buttons = [...strip.querySelectorAll("button")];
    expect(buttons).toHaveLength(5);
    expect(buttons.every(button => button.dataset.slot === "button" && button.className.includes("h-7") && button.className.includes("sm:text-xs"))).toBe(true);
  });

  it("hides the branch chip without a Git project", () => {
    mount({ workspace: workspace({ projectId: undefined }) });
    expect(container.textContent).not.toContain("feat/cursor-sidebar-dev");
    act(() => root.unmount());
    root = createRoot(container);
    mount({ workspace: undefined });
    expect(container.textContent).not.toContain("feat/cursor-sidebar-dev");
  });

  it("lists agents and reports the pick, or No agent without the mode choices", () => {
    const researcher = { id: "a1", name: "Researcher", role: "research", enabled: true } as AgentDefinition;
    const onSelectAgent = vi.fn();
    const onCreateAgent = vi.fn();
    mount({ agents: [researcher], onSelectAgent, onCreateAgent });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Runs as: Orchestrator"]')!.click());
    const menu = document.querySelector('[role="menu"][aria-label="Runs as"]')!;
    const options = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(options.map(option => option.textContent)).toEqual(["Researcher", "No agent"]);
    act(() => options[0].click());
    expect(onSelectAgent).toHaveBeenCalledWith(researcher);
    expect(document.querySelector('[role="menu"][aria-label="Runs as"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Runs as: Orchestrator"]')!.click());
    const create = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Runs as"] button')].find(item => item.textContent === "New agent…")!;
    act(() => create.click());
    expect(onCreateAgent).toHaveBeenCalledTimes(1);
  });

  it("chooses Orchestrator, Direct or an agent from one runs-as menu", () => {
    const researcher = { id: "a1", name: "Researcher", role: "research", enabled: true } as AgentDefinition;
    const onSelectAgent = vi.fn();
    const onSelectSessionKind = vi.fn();
    mount({ agents: [researcher], onSelectAgent, onSelectSessionKind, sessionKind: "orchestrator" });
    const trigger = () => container.querySelector<HTMLButtonElement>('[aria-label^="Runs as:"]')!;
    expect(trigger().getAttribute("aria-label")).toBe("Runs as: Orchestrator");
    act(() => trigger().click());
    const menu = document.querySelector('[role="menu"][aria-label="Runs as"]')!;
    const options = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(options.map(option => option.textContent?.startsWith("Orchestrator") ? "Orchestrator" : option.textContent?.startsWith("Direct") ? "Direct" : option.textContent)).toEqual(["Orchestrator", "Direct", "Researcher"]);
    expect(options.map(option => option.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    act(() => options[1].click());
    expect(onSelectSessionKind).toHaveBeenCalledWith("direct");
    expect(onSelectAgent).not.toHaveBeenCalled();

    mount({ agents: [researcher], onSelectAgent, onSelectSessionKind, sessionKind: "direct" });
    expect(trigger().getAttribute("aria-label")).toBe("Runs as: Direct");
    act(() => trigger().click());
    const researcherRow = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Runs as"] [role="menuitemradio"]')].find(option => option.textContent === "Researcher")!;
    act(() => researcherRow.click());
    expect(onSelectAgent).toHaveBeenCalledWith(researcher);

    mount({ agents: [researcher], agent: researcher, onSelectAgent, onSelectSessionKind, sessionKind: "orchestrator" });
    expect(trigger().getAttribute("aria-label")).toBe("Runs as: Researcher");
  });

  it("keeps the mode choices shut while the chat is locked", () => {
    const onSelectSessionKind = vi.fn();
    mount({ locked: true, onSelectAgent: vi.fn(), onSelectSessionKind });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Runs as: Orchestrator"]')!.click());
    const modes = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Runs as"] [role="menuitemradio"]')];
    expect(modes.every(mode => mode.disabled)).toBe(true);
    act(() => modes[1].click());
    expect(onSelectSessionKind).not.toHaveBeenCalled();
  });

  it("toggles Auto as a pressed chip", () => {
    const onToggleAutoMode = vi.fn();
    mount({ autoMode: false, onToggleAutoMode });
    const auto = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Auto")!;
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().dataset.tip).toBeTruthy();
    act(() => auto().click());
    expect(onToggleAutoMode).toHaveBeenCalledOnce();
    mount({ autoMode: true, onToggleAutoMode });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    mount({ autoMode: true, onToggleAutoMode, locked: true });
    expect(auto().disabled).toBe(true);
  });

  it("opens locked context menus and offers new settings without retargeting the chat", () => {
    const onNewChat = vi.fn();
    const { onToggleWorktree, onSelectWorkspace, onSelectBranch, onRequestBranches } = mount({ locked: true, onNewChat });
    for (const [text, label] of [["bridge-harness", "Repository"], ["feat/cursor-sidebar-dev", "Branch"], ["Work on branch", "Work mode"]]) {
      const trigger = [...container.querySelectorAll("button")].find(button => button.textContent?.includes(text))!;
      expect(trigger.disabled).toBe(false);
      act(() => trigger.click());
      const menu = document.querySelector(`[role="menu"][aria-label="${label}"]`)!;
      expect(menu).toBeTruthy();
      const choices = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
      expect(choices.every(choice => choice.disabled)).toBe(true);
      act(() => choices.forEach(choice => choice.click()));
      const newChat = menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
      act(() => newChat.click());
      expect(document.querySelector(`[role="menu"][aria-label="${label}"]`)).toBeNull();
    }
    expect(onNewChat).toHaveBeenCalledTimes(3);
    expect(onToggleWorktree).not.toHaveBeenCalled();
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    expect(onSelectBranch).not.toHaveBeenCalled();
    expect(onRequestBranches).not.toHaveBeenCalled();
  });

  it("changes work mode only when a different option is selected", () => {
    const { onToggleWorktree } = mount();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Work mode: Work on branch"]')!;
    act(() => trigger.click());
    let choices = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Work mode"] [role="menuitemradio"]')];
    act(() => choices[0].click());
    expect(onToggleWorktree).not.toHaveBeenCalled();
    act(() => trigger.click());
    choices = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Work mode"] [role="menuitemradio"]')];
    act(() => {
      choices[1].click();
    });
    expect(onToggleWorktree).toHaveBeenCalledOnce();
  });

  it("checks Git HEAD rather than a stale stored branch name", () => {
    const { onSelectBranch } = mount({
      workspace: workspace({ branch: "feat/cursor-sidebar-dev" }),
      currentBranch: "main",
      branches: ["feat/cursor-sidebar-dev", "main"],
    });
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("main"))!;
    act(() => trigger.click());
    const menu = document.querySelector('[role="menu"][aria-label="Branch"]')!;
    const current = [...menu.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === "main" || button.textContent?.includes("main"))!;
    act(() => current.click());
    expect(onSelectBranch).not.toHaveBeenCalled();
    act(() => trigger.click());
    const menuAgain = document.querySelector('[role="menu"][aria-label="Branch"]')!;
    const previous = [...menuAgain.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("feat/cursor-sidebar-dev"))!;
    act(() => previous.click());
    expect(onSelectBranch).toHaveBeenCalledWith("feat/cursor-sidebar-dev");
  });

  it("loads local branches and switches to a selected branch", () => {
    const { onRequestBranches, onSelectBranch } = mount();
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("feat/cursor-sidebar-dev"))!;
    act(() => trigger.click());
    expect(onRequestBranches).toHaveBeenCalledOnce();
    const menu = document.querySelector('[role="menu"][aria-label="Branch"]')!;
    const main = [...menu.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("main"))!;
    act(() => main.click());
    expect(onSelectBranch).toHaveBeenCalledWith("main");
  });

  it("moves focus through menu items with the keyboard and restores the trigger", async () => {
    mount();
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("bridge-harness"))!;
    act(() => trigger.click());
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));

    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Repository"]')!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(document.activeElement).toBe(items[0]);

    act(() => {
      items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);

    act(() => {
      items[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    expect(document.querySelector('[role="menu"][aria-label="Repository"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("focuses branches that arrive after the menu opens", async () => {
    mount({ branches: [] });
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("feat/cursor-sidebar-dev"))!;
    act(() => trigger.click());
    mount({ branches: [], branchBusy: true });
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));

    mount({ branches: ["feat/cursor-sidebar-dev", "main"], branchBusy: false });
    const firstBranch = () => document.querySelector<HTMLButtonElement>(
      '[role="menu"][aria-label="Branch"] [role="menuitemradio"]',
    );
    // Focus moves on an animation frame. Wait for it rather than for a fixed
    // 20ms, which a loaded CI runner can outlast.
    for (let tries = 0; tries < 50 && (!firstBranch() || document.activeElement !== firstBranch()); tries += 1) {
      await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    }
    expect(document.activeElement).toBe(firstBranch());
  });

  it("restores the branch trigger when loading is dismissed with Escape", async () => {
    mount({ branches: [] });
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("feat/cursor-sidebar-dev"))!;
    act(() => {
      trigger.focus();
      trigger.click();
    });
    mount({ branches: [], branchBusy: true });
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    expect(document.querySelector('[role="menu"][aria-label="Branch"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not switch the workspace root while using an isolated worktree", () => {
    const { onRequestBranches } = mount({ worktree: true });
    const branch = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.includes("feat/cursor-sidebar-dev"))!;
    expect(branch.disabled).toBe(false);
    act(() => branch.click());
    expect(document.querySelector('[role="menu"][aria-label="Branch"]')?.textContent).toContain("isolated worktree");
    expect(onRequestBranches).not.toHaveBeenCalled();
  });
});
