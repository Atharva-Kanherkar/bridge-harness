// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { WorkflowDetail, WorkflowDetailActions, grantLine, stepText, type WorkflowDetailProps } from "./WorkflowDetail";

const PROJECT: Project = {
  id: "proj-1",
  name: "Bridge",
  path: "/tmp/bridge",
  createdAt: "2026-11-01T00:00:00Z",
};

function makeWorkflow(overrides?: Partial<Workflow>): Workflow {
  return {
    id: "wf-1",
    revisionId: "rev-1",
    revision: 1,
    enabled: true,
    approved: true,
    disabledReason: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    repoFilePath: ".bridge/workflows/triage-and-patch.toml",
    definition: {
      name: "Triage and patch",
      projectId: "proj-1",
      steps: [
        {
          harness: "claude",
          model: "claude-sonnet-4-6",
          instructions: "Read the Slack mention in #eng.",
          servers: ["claude.ai Slack"],
          files: "none",
        },
        {
          harness: "codex",
          model: "gpt-5.4",
          instructions: "Patch the failing test in a worktree.",
          servers: [],
          files: "worktree",
        },
      ],
      trigger: { kind: "event", event: "slack_mention", channel: "eng" },
      grants: [{ server: "claude.ai Slack", read: true, write: "never" }],
      alwaysAllow: [],
      files: "worktree",
      budget: { maxWallSeconds: 600, maxTurns: 24, maxToolCalls: 64, maxOutputTokens: null, costCeilingMicrousd: null },
      expectedResult: "A patched worktree.",
      notify: { onSuccess: true },
    },
    ...overrides,
  };
}

function makeRun(overrides?: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: "run-1",
    workflowId: "wf-1",
    revisionId: "rev-1",
    triggerKind: "event",
    dryRun: false,
    missedSlots: 0,
    status: "succeeded",
    createdAt: "2026-11-02T09:00:00Z",
    startedAt: "2026-11-02T09:00:01Z",
    finishedAt: "2026-11-02T09:00:15Z",
    summary: "Patched the test.",
    quotaUnknown: false,
    unread: true,
    eventCount: 1,
    event: {
      key: "slack:1",
      kind: "slack_mention",
      title: "#eng · Priya: checkout is flaky",
      occurredAt: "2026-11-02T09:00:00Z",
      payload: {},
    },
    ...overrides,
  };
}

const noop = () => {};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("WorkflowDetail", () => {
  it("renders all steps and agent chain for a multi-step workflow", async () => {
    await act(async () => {
      root.render(
        <WorkflowDetail
          workflow={makeWorkflow()}
          runs={[]}
          projects={[PROJECT]}
          nextRunAt={null}
          busy={false}
          onBack={noop}
          onRun={noop}
          onToggle={noop}
          onApprove={noop}
          onEdit={noop}
          onDelete={noop}
          onOpenRun={noop}
        />,
      );
    });
    // Each step names its own agent.
    expect(container.textContent).toContain("Claude · claude-sonnet-4-6");
    expect(container.textContent).toContain("Codex · gpt-5.4");
    expect(container.textContent).toContain("Step 1");
    expect(container.textContent).toContain("Step 2");
    expect(container.textContent).toContain("Read the Slack mention in #eng.");
    expect(container.textContent).toContain("Patch the failing test in a worktree.");
    expect(container.textContent).toContain(".bridge/workflows/triage-and-patch.toml");
  });

  it("labels single and batched event runs instead of calling them schedule", async () => {
    const runs: WorkflowRun[] = [
      makeRun({ id: "run-single" }),
      makeRun({ id: "run-batch", eventCount: 3 }),
      makeRun({ id: "run-fallback", eventCount: 1, event: null }),
    ];
    await act(async () => {
      root.render(
        <WorkflowDetail
          workflow={makeWorkflow()}
          runs={runs}
          projects={[PROJECT]}
          nextRunAt={null}
          busy={false}
          onBack={noop}
          onRun={noop}
          onToggle={noop}
          onApprove={noop}
          onEdit={noop}
          onDelete={noop}
          onOpenRun={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("#eng · Priya: checkout is flaky");
    expect(container.textContent).toContain("3 events");
    expect(container.textContent).not.toContain("schedule");
    const runButtons = [...container.querySelectorAll("button")].filter(b => b.textContent?.includes("Succeeded"));
    expect(runButtons).toHaveLength(3);
    expect(runButtons[2].textContent).toContain("event");
  });
});

describe("WorkflowDetail page", () => {
  const tomorrowAt = (hour: number) => { const at = new Date(); at.setDate(at.getDate() + 1); at.setHours(hour, 0, 0, 0); return at.toISOString(); };
  const props = (overrides: Partial<WorkflowDetailProps> = {}): WorkflowDetailProps => ({
    workflow: makeWorkflow(), runs: [], projects: [PROJECT], nextRunAt: null, busy: false,
    onBack: noop, onRun: vi.fn(), onToggle: vi.fn(), onApprove: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onOpenRun: vi.fn(), onShare: vi.fn(),
    ...overrides,
  });
  const mount = (value: WorkflowDetailProps) => act(async () => root.render(<><WorkflowDetailActions {...value}/><WorkflowDetail {...value}/></>));
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim() === label);
  const more = () => document.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
  const frame = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });

  it("shows the effective access of each step before approval, including inherited and empty grants", async () => {
    const workflow = makeWorkflow({ approved: false });
    const [first, second] = workflow.definition.steps;
    workflow.definition.steps = [{ ...first, servers: null }, { ...second, files: null }, { ...first, servers: [] }];
    await mount(props({ workflow }));
    const steps = container.querySelectorAll("ol > li");
    expect(steps[0].textContent).toContain("claude.ai Slack");
    expect(steps[0].textContent).not.toContain("Worktree");
    expect(steps[1].textContent).toContain("Worktree");
    expect(steps[1].textContent).not.toContain("Slack");
    expect(steps[2].textContent).toContain("No connectors or files");
  });

  it("leads with Dry run and Run now, and puts Approve first while it is unapproved", async () => {
    const value = props();
    await mount(value);
    expect(button("Dry run")).toBeDefined();
    expect(button("Run now")!.disabled).toBe(false);
    expect(button("Approve")).toBeUndefined();
    await act(async () => button("Dry run")!.click());
    expect(value.onRun).toHaveBeenCalledWith(true);
    await mount(props({ workflow: makeWorkflow({ approved: false }) }));
    expect(button("Approve")).toBeDefined();
    expect(button("Run now")!.disabled).toBe(true);
    // Approve is the primary action; Run now steps back to a plain one.
    expect(button("Approve")!.className).toContain("bg-foreground");
    expect(button("Run now")!.className).not.toContain("bg-foreground text-background");
  });

  it("opens More with Edit, Pause, Share, a divider and Delete, and hands focus back to More", async () => {
    const value = props();
    await mount(value);
    await act(async () => more().click());
    const menu = document.querySelector('[role="menu"]')!;
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect([...menu.children].map(child => child.getAttribute("role") === "separator" ? "|" : child.textContent)).toEqual(["Edit workflow", "Pause", "Share with team", "|", "Delete workflow"]);
    expect(menu.querySelector('[aria-label="Delete workflow"]')!.className).toContain("text-destructive");
    await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await frame();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more());
    await act(async () => more().click());
    await act(async () => button("Pause")!.click());
    await frame();
    expect(value.onToggle).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more());
  });

  it("offers Resume for a paused workflow", async () => {
    await mount(props({ workflow: makeWorkflow({ enabled: false }) }));
    await act(async () => more().click());
    expect(button("Resume")).toBeDefined();
    expect(button("Pause")).toBeUndefined();
  });

  it("says its state, project and next run under the name", async () => {
    await mount(props({ nextRunAt: tomorrowAt(9) }));
    expect(container.querySelector("h1")!.textContent).toBe("Triage and patch");
    expect(container.querySelector("h1")!.nextElementSibling!.textContent).toBe("Active · Bridge · Next run tomorrow at 09:00");
    await mount(props({ workflow: makeWorkflow({ enabled: false }), nextRunAt: tomorrowAt(9) }));
    expect(container.querySelector("h1")!.nextElementSibling!.textContent).toBe("Paused · Bridge");
  });

  it("keeps cost estimates in reach when compact library rows hide them", async () => {
    const estimatedCost = "≈ $0.040 a run · ≈ $0.88 a month";
    await mount(props({ estimatedCost }));
    expect(container.querySelector('[aria-label="Budget per run"]')!.textContent).toContain(estimatedCost);
  });

  it("titles a step from the first line of its instructions", () => {
    expect(stepText("Collect updates\nFind pull requests waiting for my review.", 0)).toEqual({ title: "Collect updates", body: "Find pull requests waiting for my review." });
    expect(stepText("Read the Slack mention in #eng.", 1)).toEqual({ title: "Step 2", body: "Read the Slack mention in #eng." });
  });

  it("names grants as access in words", async () => {
    expect(grantLine({ server: "GitHub", read: true, write: "never" })).toBe("GitHub · Read");
    expect(grantLine({ server: "Notion", read: false, write: "ask" })).toBe("Notion · Ask before writing");
    expect(grantLine({ server: "claude.ai Slack", read: true, write: "ask" })).toBe("Slack · Read, ask before writing");
    await mount(props());
    const access = container.querySelector('[aria-label="Access"]')!;
    expect(access.textContent).toContain("Slack · Read");
    expect(access.textContent).toContain("Its own worktree of Bridge");
    expect(container.querySelector('[aria-label="Budget per run"]')!.textContent).toContain("10 minutes · 64 tool calls");
    expect(container.querySelector('[aria-label="Trigger"]')!.textContent).toContain("When I'm mentioned in Slack in #eng");
  });

  it("says how a run started when it was not the schedule", async () => {
    const createdAt = new Date().toISOString();
    await mount(props({ runs: [makeRun({ id: "dry", triggerKind: "manual", dryRun: true, createdAt, event: null })] }));
    const row = [...container.querySelectorAll("button")].find(candidate => candidate.textContent?.startsWith("Succeeded"))!;
    expect(row.textContent).toMatch(/^SucceededToday, \d\d:\d\d · Dry run14s$/);
  });
});
