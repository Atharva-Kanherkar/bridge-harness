// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { WorkflowDetail } from "./WorkflowDetail";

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
    expect(container.textContent).toContain("2 steps · claude → codex");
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
    const runButtons = [...container.querySelectorAll("button")].filter(b => b.textContent?.includes("succeeded"));
    expect(runButtons).toHaveLength(3);
    expect(runButtons[2].textContent).toContain("event");
  });
});
