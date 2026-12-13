// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { Project, Workflow, WorkflowSummary } from "../../protocol/generated/protocol";
import { WorkflowsScreen } from "../WorkflowsScreen";
import { WorkflowDetail } from "./WorkflowDetail";
import { needsYou } from "./WorkflowLibrary";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

const projects: Project[] = [{
  id: "proj-1",
  name: "Bridge",
  path: "/tmp/bridge",
  createdAt: "2026-12-01T00:00:00Z",
}];

function workflowWith(overrides: Partial<Workflow>): Workflow {
  return {
    id: "wf-1",
    enabled: true,
    disabledReason: null,
    revisionId: "rev-1",
    revision: 1,
    approved: true,
    approvedAt: "2026-12-01T00:00:00Z",
    definition: {
      name: "Daily PR Triage",
      projectId: "proj-1",
      steps: [{ harness: "claude", model: "sonnet", instructions: "Triage PRs." }],
      trigger: { kind: "manual" },
      grants: [],
      alwaysAllow: [],
      files: "worktree",
      budget: { maxWallSeconds: 600, maxTurns: 24, maxToolCalls: 64, maxOutputTokens: null, costCeilingMicrousd: null },
      expectedResult: "",
      notify: { onSuccess: false },
    },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("WorkflowDetail repo file card", () => {
  it("shows the exported repo file path for a project workflow", async () => {
    const workflow = workflowWith({ repoFilePath: ".bridge/workflows/daily-pr-triage.toml" });
    await act(async () => root.render(
      <WorkflowDetail workflow={workflow} runs={[]} projects={projects} nextRunAt={null} busy={false}
        onBack={() => {}} onRun={() => {}} onToggle={() => {}} onApprove={() => {}} onEdit={() => {}} onDelete={() => {}} onOpenRun={() => {}}/>,
    ));
    expect(container.textContent).toContain("Repo file");
    expect(container.textContent).toContain(".bridge/workflows/daily-pr-triage.toml");
    expect(container.textContent).toContain("Exported to the repository on save.");
  });

  it("shows the export error when writing the repo file failed", async () => {
    const workflow = workflowWith({ repoFilePath: null, repoFileError: "refusing to write through symlink" });
    await act(async () => root.render(
      <WorkflowDetail workflow={workflow} runs={[]} projects={projects} nextRunAt={null} busy={false}
        onBack={() => {}} onRun={() => {}} onToggle={() => {}} onApprove={() => {}} onEdit={() => {}} onDelete={() => {}} onOpenRun={() => {}}/>,
    ));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Couldn't export repo file: refusing to write through symlink");
  });

  it("omits the repo file card for a no-project workflow", async () => {
    const workflow = workflowWith({
      definition: { ...workflowWith({}).definition, projectId: null, files: "none" },
      repoFilePath: null,
      repoFileError: null,
    });
    await act(async () => root.render(
      <WorkflowDetail workflow={workflow} runs={[]} projects={projects} nextRunAt={null} busy={false}
        onBack={() => {}} onRun={() => {}} onToggle={() => {}} onApprove={() => {}} onEdit={() => {}} onDelete={() => {}} onOpenRun={() => {}}/>,
    ));
    expect(container.textContent).not.toContain("Repo file");
  });
});

describe("WorkflowsScreen repo file error notice", () => {
  it("surfaces a repo file export error on the workflow row", async () => {
    const summary: WorkflowSummary = {
      id: "wf-1",
      name: "Daily PR Triage",
      projectId: "proj-1",
      enabled: true,
      disabledReason: null,
      approved: true,
      trigger: { kind: "manual" },
      harness: "claude",
      model: "sonnet",
      files: "worktree",
      updatedAt: "2026-12-01T00:00:00Z",
      nextRunAt: null,
      lastRun: null,
      connectors: [],
      averageRunCostMicrousd: null,
      monthlyCostEstimateMicrousd: null,
      repoFilePath: null,
      repoFileError: "project folder is unavailable",
    };
    vi.spyOn(bridgeApi, "listWorkflows").mockResolvedValue({ workflows: [summary] });
    vi.spyOn(bridgeApi, "listWorkflowRuns").mockResolvedValue({ runs: [] });
    await act(async () => root.render(<WorkflowsScreen projects={projects} onContinueInChat={() => {}}/>));
    await settle();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Repo file export failed: project folder is unavailable");
    // It counts as needing the person: the Needs you filter keeps it.
    expect(needsYou(summary)).toBe(true);
  });
});
