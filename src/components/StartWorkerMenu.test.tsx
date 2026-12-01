// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition, Workspace } from "../types";
import { agentShortcutCandidates } from "../agentMention";
import { ComposerContextStrip } from "./ComposerContextStrip";
import { StartWorkerMenu, workerScopeLine } from "./StartWorkerMenu";
import { MenuItem } from "./ui/menu-panel";

const agent = (overrides: Partial<AgentDefinition>): AgentDefinition => ({
  id: "bridge-research", name: "Research agent", description: "", role: "research", harness: "bridge", model: null,
  effort: "medium", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "", ...overrides,
});

const agents = [
  agent({ id: "bridge-orchestrator", name: "Bridge orchestrator", role: "orchestrator" }),
  agent({}),
  agent({ id: "bridge-implementation", name: "Implementation agent", role: "implementation", harness: "codex", model: "gpt-6.2-sol" }),
  agent({ id: "off", name: "Disabled agent", role: "verification", enabled: false }),
];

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
  document.body.querySelectorAll("[role=menu]").forEach(node => node.remove());
  vi.restoreAllMocks();
});

const trigger = () => [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Start a worker"));
const open = async () => { await act(async () => trigger()!.click()); };
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];

describe("the scope line", () => {
  // The "unless this chat has full access" clause mirrors the policy engine (policy.rs,
  // policy_coordinator.rs): a full-access chat skips the write-scope card.
  it("states each role's scope in these exact words", () => {
    expect(workerScopeLine("implementation")).toBe("Writes across the whole project, in its own worktree. Asks you first unless this chat has full access.");
    for (const role of ["research", "verification", "planning", "documentation"]) expect(workerScopeLine(role)).toBe("Read only");
  });
});

describe("Start a worker", () => {
  it("lists only non-orchestrator, enabled agents with role, model and scope", async () => {
    act(() => root.render(<StartWorkerMenu candidates={agentShortcutCandidates(agents, "")} onPick={() => undefined} />));
    await open();
    const text = rows().map(row => row.textContent ?? "");
    expect(text).toHaveLength(2);
    expect(text.join("|")).not.toContain("orchestrator");
    expect(text.join("|")).not.toContain("Disabled");
    expect(text[0]).toContain("Implementation agent");
    expect(text[0]).toContain("implementation · codex / gpt-6.2-sol");
    expect(text[0]).toContain("Writes across the whole project, in its own worktree. Asks you first unless this chat has full access.");
    expect(text[1]).toContain("Research agent");
    expect(text[1]).toContain("research · bridge / automatic model");
    expect(text[1]).toContain("Read only");
    expect(text[1]).not.toContain("Writes");
  });

  it("hands the picked candidate to onPick and closes", async () => {
    const onPick = vi.fn();
    act(() => root.render(<StartWorkerMenu candidates={agentShortcutCandidates(agents, "")} onPick={onPick} />));
    await open();
    await act(async () => rows()[1]!.click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]![0]).toMatchObject({ token: "researcher" });
    expect(rows()).toHaveLength(0);
  });

  it("names each row by the agent and describes it by role, model and scope", async () => {
    act(() => root.render(<StartWorkerMenu candidates={agentShortcutCandidates(agents, "")} onPick={() => undefined} />));
    await open();
    const row = rows()[0]!;
    const label = document.getElementById(row.getAttribute("aria-labelledby")!);
    const description = document.getElementById(row.getAttribute("aria-describedby")!);
    expect(label?.textContent).toBe("Implementation agent");
    expect(description?.textContent).toContain("implementation · codex / gpt-6.2-sol");
    expect(description?.textContent).toContain("Writes across the whole project");
    expect(row.contains(label)).toBe(true);
    expect(row.contains(description)).toBe(true);
    expect(label?.className).toContain("break-words");
    expect(label?.className).not.toContain("truncate");
  });

  it("leaves a plain menu row without the labelled-by and described-by wiring", () => {
    act(() => root.render(<MenuItem label="Archive" onClick={() => undefined} />));
    const row = container.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(row.hasAttribute("aria-labelledby")).toBe(false);
    expect(row.hasAttribute("aria-describedby")).toBe(false);
    expect(row.className).toContain("h-7");
    expect(row.querySelector("span")!.className).toBe("min-w-0 flex-1 truncate");
  });

  it("renders nothing without a candidate", () => {
    act(() => root.render(<StartWorkerMenu candidates={[]} onPick={() => undefined} />));
    expect(trigger()).toBeUndefined();
  });
});

describe("in the composer strip", () => {
  const strip = (extra: Partial<Parameters<typeof ComposerContextStrip>[0]> = {}) => act(() => root.render(
    <ComposerContextStrip workspaces={[]} workspace={{ id: "w", title: "p", branch: "main", projectId: "x", status: "ready", dirtyFiles: 0 } as Workspace}
      worktree={false} locked branches={[]} onSelectWorkspace={() => undefined} onRequestBranches={() => undefined}
      onSelectBranch={() => undefined} onToggleWorktree={() => undefined} {...extra} />));

  it("shows the control when wired and candidates exist", () => {
    strip({ workerCandidates: agentShortcutCandidates(agents, ""), onStartWorker: () => undefined });
    expect(trigger()).toBeTruthy();
  });
  it("omits it when not wired or when there is no candidate", () => {
    strip({ workerCandidates: agentShortcutCandidates(agents, "") });
    expect(trigger()).toBeUndefined();
    strip({ workerCandidates: [], onStartWorker: () => undefined });
    expect(trigger()).toBeUndefined();
  });
});
