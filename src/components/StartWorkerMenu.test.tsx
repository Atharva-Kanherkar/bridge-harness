// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition, Workspace } from "../types";
import { agentShortcutCandidates } from "../agentMention";
import { ComposerContextStrip } from "./ComposerContextStrip";
import { IMPLEMENTATION_SCOPE, READ_ONLY_SCOPE, StartWorkerMenu, workerScopeLine } from "./StartWorkerMenu";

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
  it("holds both sentences verbatim", () => {
    expect(IMPLEMENTATION_SCOPE).toBe("Writes across the whole project, in its own worktree. Asks you first unless this chat has full access.");
    expect(READ_ONLY_SCOPE).toBe("Read only");
    expect(workerScopeLine("implementation")).toBe(IMPLEMENTATION_SCOPE);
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
    expect(text[0]).toContain(IMPLEMENTATION_SCOPE);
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
