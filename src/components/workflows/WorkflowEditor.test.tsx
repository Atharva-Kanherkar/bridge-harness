// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeApi } from "../../api";
import type { WorkflowDefinition } from "../../protocol/generated/protocol";
import { WorkflowEditor, actionText, type EditorSubmit } from "./WorkflowEditor";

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
});

const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim().includes(label));

/** The weekly org digest template's definition. */
function digest(): WorkflowDefinition {
  return {
    name: "Weekly org digest",
    projectId: null,
    steps: [{ harness: "claude", model: "haiku", instructions: "", action: { kind: "orgInsight", orgId: "org_a", scope: { kind: "org" } } }],
    trigger: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Berlin" },
    grants: [],
    alwaysAllow: [],
    files: "none",
    budget: { maxWallSeconds: 600, maxTurns: 2, maxToolCalls: 1, maxOutputTokens: null, costCeilingMicrousd: null },
    expectedResult: "This week's insight on the organization's agent usage.",
    notify: { onSuccess: true },
  };
}

describe("WorkflowEditor action steps", () => {
  it("show what an action step writes instead of an instructions box, and still save", async () => {
    const options = await bridgeApi.workflowOptions();
    const submitted: EditorSubmit[] = [];
    await act(async () => root.render(<WorkflowEditor open workflow={null} initial={digest()} options={options} projects={[]} busy={false} error={null} onCancel={() => {}} onSubmit={submit => submitted.push(submit)}/>));

    expect(document.querySelector('[aria-label="Workflow instructions"]')).toBeNull();
    const action = document.querySelector("[data-action]");
    expect(action?.textContent).toBe("Writes the organization insight for the last 7 days and sends it to the organization's digest channels. It takes no instructions.");
    // Saving refuses connectors and files for this workflow, so neither is offered.
    expect(document.querySelector('[aria-label^="Read "]')).toBeNull();
    expect(document.querySelector('[aria-label="Work in a worktree"]')).toBeNull();
    expect(document.body.textContent).toContain("uses no connectors and no project files");

    const save = button("Approve and save")!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    const saved = submitted.at(-1)!.definition;
    expect(saved.steps[0]).toMatchObject({ instructions: "", action: { kind: "orgInsight", orgId: "org_a", scope: { kind: "org" } } });
    expect(saved.grants).toEqual([]);
  });

  it("names a team or person scope in the action's text", () => {
    expect(actionText({ kind: "orgInsight", orgId: "org_a", scope: { kind: "team", teamId: "t1" } })).toBe("Writes the team's insight for the last 7 days. It takes no instructions.");
    expect(actionText({ kind: "orgInsight", orgId: "org_a", scope: { kind: "person" } })).toBe("Writes the person's insight for the last 7 days. It takes no instructions.");
  });
});
