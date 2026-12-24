// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ForkSessionResult, Project, Workflow, WorkflowOptions, WorkflowRun, WorkflowSummary } from "../protocol/generated/protocol";
import { WorkflowsScreen } from "./WorkflowsScreen";
import { WorkflowRunView, runSteps } from "./workflows/WorkflowRunView";
import { harnessRefusal } from "./workflows/WorkflowEditor";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent } from "../types";
import { chooseMenuItem, openSearch } from "../testing/controls";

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
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim().includes(label));

describe("WorkflowsScreen", () => {
  it("replaces Scheduled tasks as an app", () => {
    // Workflows lives in the launcher now, as an app, not a sidebar row.
    const registry = readFileSync(resolve(process.cwd(), "src/apps/registry.ts"), "utf8");
    const sidebar = readFileSync(resolve(process.cwd(), "src/components/BridgeSidebar.tsx"), "utf8");
    expect(registry).toContain('name: "Workflows"');
    expect(registry).not.toContain("Scheduled tasks");
    expect(sidebar).not.toContain("Scheduled tasks");
  });

  it("lists a workflow without a project as No project", async () => {
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} />));
    await settle();
    expect(container.textContent).toContain("Morning brief");
    expect(container.textContent).toContain("No project");
    expect(container.textContent).toContain("Weekdays at 09:00");
  });

  it("keeps native schedules, with their actions, in their own section", async () => {
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} initialTab="native" />));
    await settle();
    expect(container.querySelector('button[aria-label="Refresh"]')).not.toBeNull();
    expect(button("New Claude automation")).toBeDefined();
  });

  it("shows the empty state when there are no workflows", async () => {
    vi.spyOn(bridgeApi, "listWorkflows").mockResolvedValue({ workflows: [] });
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} />));
    await settle();
    expect(container.textContent).toContain("Automate a job you do every day");
  });

  it("creates a no-project workflow without choosing a folder", async () => {
    const save = vi.spyOn(bridgeApi, "saveWorkflow");
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} />));
    await settle();
    await act(async () => button("New workflow")!.click());
    await settle();
    const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
    const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
      setter.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => type(field("Workflow name"), "Release notes"));
    await act(async () => type(field("Workflow instructions"), "Write release notes from merged PRs."));
    expect((document.querySelector<HTMLSelectElement>('[aria-label="Workflow project"]'))!.value).toBe("");
    await act(async () => button("Approve and save")!.click());
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    const [, definition] = save.mock.calls[0];
    expect(definition.projectId).toBeNull();
    expect(definition.files).toBe("none");
    expect(definition.name).toBe("Release notes");
  });
});

describe("drafting", () => {
  it("opens a prefilled editor from a sentence and saves nothing until confirmed", async () => {
    const draft = vi.spyOn(bridgeApi, "draftWorkflowFromText");
    const save = vi.spyOn(bridgeApi, "saveWorkflow");
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} />));
    await settle();
    const input = document.querySelector<HTMLInputElement>('[aria-label="Describe a job"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "Every Friday summarise my invoices"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => button("Draft")!.click());
    await settle();
    expect(draft).toHaveBeenCalledWith("Every Friday summarise my invoices");
    expect(document.body.textContent).toContain("Drafted workflow");
    expect(document.querySelector('[aria-label="Draft notes"]')?.textContent).toContain("Fill in the rest below");
    expect(save).not.toHaveBeenCalled();
  });

  it("opens a draft made elsewhere once, then hands it back", async () => {
    const opened = vi.fn();
    const { draft } = await bridgeApi.draftWorkflowFromText("Post release notes to #releases");
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} initialDraft={draft} onDraftOpened={opened} />));
    await settle();
    expect(document.body.textContent).toContain("Drafted workflow");
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("offers Save as workflow in the sidebar chat menu", () => {
    const sidebar = readFileSync(resolve(process.cwd(), "src/components/BridgeSidebar.tsx"), "utf8");
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(sidebar).toContain("Save as workflow…");
    expect(app).toContain("onSaveChatAsWorkflow={chat => void saveChatAsWorkflow(chat)}");
  });
});

describe("importing", () => {
  const n8n = (name: string) => ({ name, nodes: [{ name: "Start", type: "n8n-nodes-base.manualTrigger", parameters: {} }], connections: {} });
  const choose = async (content: string, name = "export.json") => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="Choose an n8n or Zapier export"]')!;
    expect(input.accept).toBe(".json,application/json");
    const file = new File([content], name, { type: "application/json" });
    // jsdom has no Blob.text(); the desktop webview does.
    Object.defineProperty(file, "text", { value: async () => content });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
  };
  const render = async () => {
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={() => {}} />));
    await settle();
  };

  it("opens one imported workflow in the editor and saves nothing", async () => {
    const importer = vi.spyOn(bridgeApi, "draftWorkflowFromImport");
    const save = vi.spyOn(bridgeApi, "saveWorkflow");
    await render();
    expect(button("Import")).toBeTruthy();
    await choose(JSON.stringify(n8n("Standup digest")));
    expect(importer).toHaveBeenCalledWith(JSON.stringify(n8n("Standup digest")));
    expect(document.body.textContent).toContain("Drafted workflow");
    expect(document.querySelector<HTMLInputElement>('[aria-label="Workflow name"]')!.value).toBe("Standup digest");
    expect(document.querySelector('[aria-label="Draft notes"]')?.textContent).toContain('Imported from n8n "Standup digest"');
    expect(save).not.toHaveBeenCalled();
  });

  it("lists several imported workflows and opens the one chosen", async () => {
    const save = vi.spyOn(bridgeApi, "saveWorkflow");
    await render();
    await choose(JSON.stringify({ zaps: [{ title: "Mentions to Notion", nodes: {} }, { title: "Weekly report", nodes: {} }] }));
    const list = document.querySelector('[aria-label="Imported workflows"]')!;
    expect(list.textContent).toContain("2 workflows from Zapier");
    expect(list.textContent).toContain("Mentions to Notion");
    expect(list.textContent).toContain("Weekly report");
    expect(document.body.textContent).not.toContain("Drafted workflow");
    await act(async () => button("Weekly report")!.click());
    await settle();
    expect(document.querySelector<HTMLInputElement>('[aria-label="Workflow name"]')!.value).toBe("Weekly report");
    expect(save).not.toHaveBeenCalled();
    await act(async () => button("Cancel")!.click());
    await settle();
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeTruthy();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Dismiss imported workflows"]')!.click());
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("shows why a file is refused and opens nothing", async () => {
    await render();
    await choose("{ not json");
    expect(container.textContent).toContain("This isn't valid JSON.");
    expect(document.body.textContent).not.toContain("Drafted workflow");
    await choose(JSON.stringify({ hello: "world" }));
    expect(container.textContent).toContain("This isn't an n8n or Zapier export");
  });

  it("refuses a file over 2 MiB without sending it", async () => {
    const importer = vi.spyOn(bridgeApi, "draftWorkflowFromImport");
    await render();
    await choose("x".repeat(2 * 1024 * 1024 + 1));
    expect(container.textContent).toContain("larger than 2 MiB");
    expect(importer).not.toHaveBeenCalled();
  });

  it("sends a file of exactly 2 MiB, and the API counts bytes rather than characters", async () => {
    const importer = vi.spyOn(bridgeApi, "draftWorkflowFromImport");
    await render();
    await choose("x".repeat(2 * 1024 * 1024));
    expect(importer).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("larger than 2 MiB");
    // "é" takes two bytes in UTF-8.
    await expect(bridgeApi.draftWorkflowFromImport("é".repeat(1024 * 1024 + 1))).rejects.toThrow("larger than 2 MiB");
  });

  it("clears the last error and list on the next file, and is ready again after a refusal", async () => {
    await render();
    await choose("{ not json");
    expect(container.textContent).toContain("This isn't valid JSON.");
    expect(button("Import")!.getAttribute("aria-busy")).toBeNull();
    await choose(JSON.stringify({ zaps: [{ title: "One", nodes: {} }, { title: "Two", nodes: {} }] }));
    expect(container.textContent).not.toContain("This isn't valid JSON.");
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeTruthy();
    await choose(JSON.stringify({ hello: "world" }));
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeNull();
    expect(container.textContent).toContain("This isn't an n8n or Zapier export");
  });

  it("resets the file input so the same file can be chosen again", async () => {
    await render();
    const input = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="Choose an n8n or Zapier export"]')!;
    let value = "C:\\fakepath\\export.json";
    Object.defineProperty(input, "value", { configurable: true, get: () => value, set: next => { value = next; } });
    await choose(JSON.stringify(n8n("Again")));
    expect(value).toBe("");
  });

  it("drops an import that answers after the person opened another editor", async () => {
    const { draft } = await bridgeApi.draftWorkflowFromText("Post release notes to #releases");
    const late = (count: number) => ({
      format: "n8n" as const,
      drafts: Array.from({ length: count }, (_, index) => ({ sourceName: `Late ${index}`, draft: { ...draft, definition: { ...draft.definition, name: `Late import ${index}` } } })),
    });
    let answer: (result: ReturnType<typeof late>) => void = () => {};
    vi.spyOn(bridgeApi, "draftWorkflowFromImport").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await render();
    await choose("{}");
    expect(button("Import")!.getAttribute("aria-busy")).toBe("true");
    await act(async () => button("New workflow")!.click());
    await settle();
    const name = () => document.querySelector<HTMLInputElement>('[aria-label="Workflow name"]')!.value;
    expect(name()).toBe("");
    await act(async () => answer(late(1)));
    await settle();
    expect(name(), "the late draft does not replace the open editor").toBe("");
    expect(document.querySelector('[aria-label="Draft notes"]')).toBeNull();
    await act(async () => button("Cancel")!.click());
    await settle();
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeNull();
    expect(button("Import")!.getAttribute("aria-busy")).toBeNull();

    // A late list is dropped too, and so is a late refusal.
    await choose("{}");
    await act(async () => button("New workflow")!.click());
    await settle();
    await act(async () => answer(late(2)));
    await settle();
    await act(async () => button("Cancel")!.click());
    await settle();
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeNull();

    // A newer import wins over an older one that answers later.
    await choose("{}");
    const first = answer;
    await choose("{}");
    const second = answer;
    await act(async () => second(late(1)));
    await settle();
    expect(name()).toBe("Late import 0");
    await act(async () => button("Cancel")!.click());
    await settle();
    await act(async () => first(late(2)));
    await settle();
    expect(document.querySelector('[aria-label="Imported workflows"]')).toBeNull();
    expect(document.querySelector('[aria-label="Workflow name"]')).toBeNull();
  });

  it("still opens an import that answers while nothing else moved", async () => {
    const { draft } = await bridgeApi.draftWorkflowFromText("Post release notes to #releases");
    let answer: (result: { format: "n8n"; drafts: { sourceName: string; draft: typeof draft }[] }) => void = () => {};
    vi.spyOn(bridgeApi, "draftWorkflowFromImport").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await render();
    await choose("{}");
    await act(async () => answer({ format: "n8n", drafts: [{ sourceName: "On time", draft: { ...draft, definition: { ...draft.definition, name: "On time" } } }] }));
    await settle();
    expect(document.querySelector<HTMLInputElement>('[aria-label="Workflow name"]')!.value).toBe("On time");
  });

  it("counts each listed workflow's notes", async () => {
    const { draft } = await bridgeApi.draftWorkflowFromText("Post release notes to #releases");
    vi.spyOn(bridgeApi, "draftWorkflowFromImport").mockResolvedValue({
      format: "n8n",
      drafts: [
        { sourceName: "Single", draft: { ...draft, notes: ["one"] } },
        { sourceName: "Pair", draft: { ...draft, notes: ["one", "two"] } },
      ],
    });
    await render();
    await choose("{}");
    const list = document.querySelector('[aria-label="Imported workflows"]')!;
    expect(list.textContent).toContain("2 workflows from n8n");
    expect(button("Single")!.textContent).toMatch(/1 note$/);
    expect(button("Pair")!.textContent).toMatch(/2 notes$/);
  });

  it("saves only when the person presses save", async () => {
    const save = vi.spyOn(bridgeApi, "saveWorkflow");
    await render();
    await choose(JSON.stringify(n8n("Release notes")));
    expect(save).not.toHaveBeenCalled();
    await act(async () => button("Approve and save")!.click());
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1].name).toBe("Release notes");
  });
});

describe("harnessRefusal", () => {
  const options: WorkflowOptions = {
    harnesses: [
      { id: "claude", label: "Claude", available: true, connectorsAllowed: true, connectorsReason: null, worktreeAllowed: true, defaultModel: "haiku", models: [] },
      { id: "codex", label: "Codex", available: true, connectorsAllowed: false, connectorsReason: "no per-tool authority", worktreeAllowed: false, defaultModel: null, models: [] },
    ],
    servers: [],
  };

  it("disables a harness that cannot enforce tool identities, with the gate's reason", () => {
    expect(harnessRefusal(options, "codex", { files: "none", grants: [] })).toBe("no per-tool authority");
    expect(harnessRefusal(options, "claude", { files: "none", grants: [{ server: "s", read: true, write: "never" }] })).toBeNull();
    expect(harnessRefusal(options, "claude", { files: "worktree", grants: [] })).toBeNull();
  });

  it("disables a worktree job on a harness core refuses, with the gate's reason rather than a guess", () => {
    // Core refuses a Codex worktree workflow on save, so it is not offered.
    expect(harnessRefusal(options, "codex", { files: "worktree", grants: [] })).toBe("no per-tool authority");
    const unexplained = { ...options, harnesses: [{ ...options.harnesses[1], connectorsReason: null }] };
    expect(harnessRefusal(unexplained, "codex", { files: "worktree", grants: [] })).toBe("cannot run worktree jobs");
  });
});

describe("WorkflowRunView", () => {
  const workflow = {
    id: "wf-1", enabled: true, disabledReason: null, revisionId: "r1", revision: 1, approved: true, approvedAt: null,
    createdAt: "2026-10-29T00:00:00Z", updatedAt: "2026-10-29T00:00:00Z",
    definition: { name: "Release notes", projectId: null, steps: [{ harness: "claude", model: "haiku", instructions: "x" }], trigger: { kind: "manual" }, grants: [], alwaysAllow: [], files: "none", budget: { maxWallSeconds: 600, maxTurns: 24, maxToolCalls: 64, maxOutputTokens: null, costCeilingMicrousd: null }, expectedResult: "", notify: { onSuccess: false } },
  } as Workflow;
  const run: WorkflowRun = {
    id: "run-1", workflowId: "wf-1", revisionId: "r1", triggerKind: "manual", missedSlots: 0, dryRun: false, status: "succeeded",
    failureCode: null, summary: "Posted the notes.", sessionId: "session-1", quotaUnknown: false, costMicrousd: null, tokens: 1200, unread: true,
    scheduledFor: null, startedAt: "2026-10-29T00:00:01Z", finishedAt: "2026-10-29T00:01:01Z", createdAt: "2026-10-29T00:00:00Z",
  };

  it("continues a run in a normal chat by forking it", async () => {
    vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
    vi.spyOn(bridgeApi, "sessionForest").mockResolvedValue({ entries: [{ id: "entry-1", sequence: 1 }, { id: "entry-2", sequence: 2 }] } as never);
    const fork = vi.spyOn(bridgeApi, "forkSession").mockResolvedValue({ sessionId: "chat-2" } as ForkSessionResult);
    const onContinue = vi.fn();
    await act(async () => root.render(<WorkflowRunView workflow={workflow} run={run} onContinue={onContinue} />));
    await settle();
    expect(container.textContent).toContain("Posted the notes.");
    await act(async () => button("Continue in chat")!.click());
    await settle();
    expect(fork).toHaveBeenCalledWith("session-1", "entry-2", "Release notes (continued)", null, null, "shared");
    expect(onContinue).toHaveBeenCalledWith({ sessionId: "chat-2" });
  });

  it("opens each step of a multi-step workflow run by its session id without reading app state", async () => {
    const multiStepWorkflow = {
      ...workflow,
      definition: {
        ...workflow.definition,
        steps: [
          { harness: "claude", model: "haiku", instructions: "Gather PRs" },
          { harness: "codex", model: "gpt-5", instructions: "Draft notes" },
        ],
      },
    } as Workflow;
    const multiStepRun: WorkflowRun = {
      ...run,
      sessionId: "step-session-1",
      steps: [
        { index: 0, harness: "claude", model: "haiku", status: "succeeded", sessionId: "step-session-1", summary: "Found 4 PRs.", failureCode: null, startedAt: "2026-10-29T00:00:01Z", finishedAt: "2026-10-29T00:00:20Z" },
        { index: 1, harness: "codex", model: "gpt-5", status: "succeeded", sessionId: "step-session-2", summary: "Drafted notes.", failureCode: null, startedAt: "2026-10-29T00:00:21Z", finishedAt: "2026-10-29T00:01:01Z" },
      ],
    };
    const stateSpy = vi.spyOn(bridgeApi, "state");
    const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockImplementation(async (sessionId, after = 0) => after > 0 ? [] : [
      { sequence: 1, kind: asWireKind("assistant.message"), itemId: null, data: {}, status: null, role: "assistant", text: `Output from ${sessionId}`, title: null, providerMeta: {} } as unknown as AgentEvent,
    ]);
    await act(async () => root.render(<WorkflowRunView workflow={multiStepWorkflow} run={multiStepRun} onContinue={() => {}} />));
    await settle();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(replay).toHaveBeenCalledWith("step-session-1", 0, 1000);
    expect(container.textContent).toContain("Output from step-session-1");
    await act(async () => button("Step 2")!.click());
    await settle();
    expect(replay).toHaveBeenCalledWith("step-session-2", 0, 1000);
    expect(container.textContent).toContain("Output from step-session-2");
  });

  it("shows what the agent said as formatted text, without rich fences", async () => {
    const said = "- **Riskiest file:** `src/upload.rs`\n\n```html\n<b>from a PR body</b>\n```";
    vi.spyOn(bridgeApi, "replaySessionEvents").mockImplementation(async (_session, after = 0) => after > 0 ? [] : [
      { sequence: 1, kind: asWireKind("assistant.message"), itemId: null, data: {}, status: null, role: "assistant", text: said, title: null, providerMeta: {} } as unknown as AgentEvent,
    ]);
    await act(async () => root.render(<WorkflowRunView workflow={workflow} run={run} onContinue={() => {}} />));
    await settle();
    expect(container.querySelector("strong")?.textContent).toBe("Riskiest file:");
    expect(container.querySelector("code")?.textContent).toBe("src/upload.rs");
    expect(container.textContent).not.toContain("**");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("shows the pending card of a long run whose approval comes after the first page of events", async () => {
    // A long run: hundreds of calls, then the write it is waiting on.
    const slack = "mcp__claude_ai_Slack__slack_send_message";
    const history = Array.from({ length: 1499 }, (_, index) => ({
      sequence: index + 1, kind: asWireKind(index % 2 ? "tool.completed" : "tool.started"), itemId: `t${Math.floor(index / 2)}`,
      data: { name: "mcp__claude_ai_Linear__list_issues" }, status: "completed", role: null, text: null, title: "mcp__claude_ai_Linear__list_issues", providerMeta: {},
    })) as unknown as AgentEvent[];
    history.push({ sequence: 1500, kind: asWireKind("permission.requested"), itemId: "write", data: { tool_name: slack }, status: "pending", role: null, text: null, title: slack, providerMeta: {} } as unknown as AgentEvent);
    // The server's paging: events after the cursor, at most `limit` of them.
    const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockImplementation(async (_session, after = 0, limit = 500) =>
      history.filter(event => event.sequence > after).slice(0, limit));
    const resolve = vi.spyOn(bridgeApi, "resolveApproval").mockResolvedValue({} as never);
    await act(async () => root.render(<WorkflowRunView workflow={workflow} run={{ ...run, status: "waiting_approval", summary: null }} onContinue={() => {}} />));
    await settle();
    expect(replay.mock.calls.length).toBeGreaterThan(1);
    expect(container.textContent).toContain("Slack · slack_send_message");
    await act(async () => button("Allow once")!.click());
    await settle();
    expect(resolve).toHaveBeenCalledWith("session-1", 1500, "accept");
  });

  it("offers the three answers only on a card Bridge has not decided", () => {
    const event = (sequence: number, kind: string, data: Record<string, unknown>, status = "pending") =>
      ({ sequence, kind: asWireKind(kind), data, status, role: null, text: null, title: null, providerMeta: {} }) as unknown as AgentEvent;
    const steps = runSteps([
      event(1, "permission.requested", { tool_name: "mcp__claude_ai_Slack__slack_send_message", resolvedBy: "workflow" }, "settling"),
      event(2, "permission.requested", { tool_name: "mcp__claude_ai_Slack__slack_delete_message" }),
    ]);
    expect(steps.map(step => Boolean(step.pending))).toEqual([false, true]);
    expect(steps[1].title).toBe("Slack · slack_delete_message");
    expect(steps[1].identity).toBe("mcp__claude_ai_Slack__slack_delete_message");
  });

  it("shows each tool call once, with what was decided and whether it ran", () => {
    // The shapes a real dry run records: a call's events share its tool_use id.
    const event = (sequence: number, kind: string, fields: Record<string, unknown>) =>
      ({ sequence, kind: asWireKind(kind), itemId: null, data: {}, status: null, role: null, text: null, title: null, providerMeta: {}, ...fields }) as unknown as AgentEvent;
    const slack = "mcp__claude_ai_Slack__slack_send_message";
    const steps = runSteps([
      event(4, "tool.started", { itemId: "t1", title: "mcp__claude_ai_Linear__list_issues", data: { name: "mcp__claude_ai_Linear__list_issues" } }),
      event(5, "tool.completed", { itemId: "t1", status: "completed", text: "ok" }),
      event(6, "tool.started", { itemId: "t2", title: slack, data: { name: slack } }),
      event(7, "permission.requested", { itemId: "t2", status: "settling", data: { tool_name: slack } }),
      event(9, "permission.resolved", { itemId: "t2", status: "declined", data: { requestEventId: 7, decision: "decline", resolvedBy: "workflow", reason: "dry run: `x` was recorded as a preview, not sent" } }),
      event(10, "tool.completed", { itemId: "t2", status: "failed", text: "not approved for this run" }),
      event(11, "assistant.message", { role: "assistant", text: "Would post.\n```workflow-result\n{\"status\":\"done\",\"summary\":\"Would post.\"}\n```" }),
    ], false);
    expect(steps.map(step => [step.title, step.icon, step.detail])).toEqual([
      ["Linear · list_issues", "ok", "ran"],
      ["Slack · slack_send_message", "denied", "dry run: recorded as a preview, not sent"],
      ["Agent", "say", "Would post."],
    ]);
    const allowed = runSteps([
      event(6, "tool.started", { itemId: "t2", title: slack, data: { name: slack } }),
      event(7, "permission.requested", { itemId: "t2", status: "pending", data: { tool_name: slack } }),
      event(9, "permission.resolved", { itemId: "t2", data: { requestEventId: 7, decision: "accept", resolvedBy: "user" } }),
      event(10, "tool.completed", { itemId: "t2", status: "completed" }),
    ]);
    expect(allowed.map(step => step.detail)).toEqual(["allowed by you, then ran"]);
  });
});

describe("Workflows library", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const run = (workflowId: string, status: WorkflowRun["status"], minutes: number, unread = false) => ({ id: `run-${workflowId}`, workflowId, status, triggerKind: "schedule", createdAt: minutesAgo(minutes), startedAt: minutesAgo(minutes), finishedAt: null, unread }) as WorkflowRun;
  const summary = (id: string, name: string, overrides: Partial<WorkflowSummary>): WorkflowSummary => ({
    id, name, projectId: "p1", enabled: true, disabledReason: null, approved: true, trigger: { kind: "manual" }, harness: "claude", model: "sonnet",
    files: "none", updatedAt: minutesAgo(100), nextRunAt: null, lastRun: null, ...overrides,
  });
  const rows = [
    summary("w1", "Inbox triage", { trigger: { kind: "event", event: "gmail_message_received" }, lastRun: run("w1", "waiting_approval", 3, true) }),
    summary("w2", "Release notes", { harness: "codex", trigger: { kind: "schedule", cron: "0 16 * * 5", timezone: "UTC" }, lastRun: run("w2", "failed", 24, true) }),
    summary("w3", "Archive stale drafts", { enabled: false, trigger: { kind: "schedule", cron: "0 10 * * 1", timezone: "UTC" }, lastRun: run("w3", "succeeded", 30) }),
  ];
  const mountLibrary = async () => {
    vi.spyOn(bridgeApi, "listWorkflows").mockResolvedValue({ workflows: rows });
    vi.spyOn(bridgeApi, "listWorkflowRuns").mockResolvedValue({ runs: rows.map(row => row.lastRun!) });
    await act(async () => root.render(<WorkflowsScreen projects={[{ id: "p1", name: "Bridge" } as Project]} onContinueInChat={() => {}} />));
    await settle();
  };
  const tableRows = () => [...container.querySelectorAll<HTMLElement>('[role="table"] [role="row"]')].slice(1);
  const names = () => tableRows().map(row => row.querySelector('[role="cell"]')!.textContent!.split(/Claude|Codex/)[0]);
  const tab = (label: string) => [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(candidate => candidate.textContent?.startsWith(label))!;
  const typeInto = (element: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const filterButton = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Filter workflows"]')!;

  it("puts settings and New workflow in the toolbar, above the scroll area", async () => {
    await mountLibrary();
    const toolbar = container.querySelector('[data-slot="app-toolbar"]')!;
    expect(toolbar.textContent).toContain("Workflows");
    expect(toolbar.querySelector('[aria-label="Workflow settings"]')).not.toBeNull();
    expect([...toolbar.querySelectorAll("button")].some(candidate => candidate.textContent === "New workflow")).toBe(true);
    expect(toolbar.closest(".overflow-y-auto")).toBeNull();
  });

  it("counts every workflow on All and the runs that need you on Inbox", async () => {
    await mountLibrary();
    expect(tab("All").textContent).toBe("All3");
    expect(tab("Inbox").getAttribute("aria-label")).toBe("Inbox, 2 need you");
  });

  it("fills each row's cells: what it is, what starts it, its last and next run", async () => {
    await mountLibrary();
    const [inbox, release, archive] = tableRows().map(row => [...row.querySelectorAll('[role="cell"]')].map(cell => cell.textContent));
    expect(inbox[0]).toContain("Inbox triage");
    expect(inbox[0]).toContain("Claude · Bridge");
    expect(inbox.slice(1, 4)).toEqual(["New email", "Last runWaiting for you3 min ago", "Next runOn event"]);
    expect(release.slice(1, 4)).toEqual(["Fridays at 16:00", "Last runFailed24 min ago", "Next runNot scheduled"]);
    expect(archive[3]).toBe("Next runPaused");
    expect(tableRows()[0].querySelector(".lucide-inbox")).not.toBeNull();
    expect(tableRows()[2].querySelector(".lucide-archive")).not.toBeNull();
    // A paused workflow cannot be run from its row.
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Run Archive stale drafts now"]')!.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the run button outside the button that opens the row", async () => {
    await mountLibrary();
    const runNow = vi.spyOn(bridgeApi, "runWorkflow");
    const [first] = tableRows();
    const runButton = first.querySelector<HTMLButtonElement>('[aria-label="Run Inbox triage now"]')!;
    const opener = first.querySelector<HTMLButtonElement>("button")!;
    expect(opener).not.toBe(runButton);
    expect(opener.closest('[role="cell"]')).toBe(first.querySelector('[role="cell"]'));
    expect(first.querySelector('button [role="cell"]')).toBeNull();
    expect(opener.contains(runButton)).toBe(false);
    await act(async () => runButton.click());
    await settle();
    expect(runNow).toHaveBeenCalledWith("w1", expect.any(String), false);
  });

  it("narrows by name and by state, says when nothing matches, and Clear filters resets both", async () => {
    await mountLibrary();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Search workflows"]')!.click());
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search workflows"]')!;
    expect(document.activeElement).toBe(search);
    await act(async () => typeInto(search, "release"));
    expect(names()).toEqual(["Release notes"]);
    await act(async () => typeInto(search, ""));
    await chooseMenuItem(container, "Filter workflows", "Failed");
    expect(names()).toEqual(["Release notes"]);
    expect(filterButton().textContent).toBe("Failed");
    expect(filterButton().getAttribute("aria-haspopup")).toBe("menu");
    // Counts are the library's, not the filter's.
    expect(tab("All").textContent).toBe("All3");
    expect(tab("Inbox").getAttribute("aria-label")).toBe("Inbox, 2 need you");
    // Collapsing on blur can move Filter out from under a pointer before click.
    expect(search.isConnected).toBe(true);
    await act(async () => typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Search workflows"]')!, "inbox"));
    expect(tableRows()).toHaveLength(0);
    expect(container.querySelector('[role="status"]')!.textContent).toContain("No workflows match “inbox” in Failed.");
    await act(async () => button("Clear filters")!.click());
    expect(names()).toEqual(["Inbox triage", "Release notes", "Archive stale drafts"]);
    expect(filterButton().getAttribute("aria-label")).toBe("Filter workflows: All");
    expect(container.querySelector('input[aria-label="Search workflows"]')).toBeNull();
  });

  it("returns focus to Search after Escape", async () => {
    await mountLibrary();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Search workflows"]')!.click());
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search workflows"]')!;
    await act(async () => typeInto(search, "inbox"));
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.querySelector('input[aria-label="Search workflows"]')).toBeNull();
    expect(tableRows()).toHaveLength(3);
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Search workflows"]'));
  });

  it("keeps the tab focused, and the query showing, when returning to All", async () => {
    await mountLibrary();
    const search = await openSearch(container, "Search workflows");
    await act(async () => typeInto(search, "release"));
    await act(async () => { tab("All").focus(); tab("All").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.activeElement).toBe(tab("Inbox"));
    await act(async () => tab("Inbox").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(document.activeElement).toBe(tab("All"));
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search workflows"]')?.value).toBe("release");
    expect(names()).toEqual(["Release notes"]);
  });

  it("folds the trigger under the name below 760 px and stacks fields below 540 px", async () => {
    await mountLibrary();
    const table = container.querySelector<HTMLElement>('[role="table"]')!;
    expect(table.className).toContain("@min-[760px]/main:grid-cols-[minmax(0,2.3fr)_minmax(0,1.8fr)_minmax(0,1.65fr)_minmax(0,1.3fr)_minmax(36px,max-content)]");
    expect(table.className).toContain("@min-[540px]/main:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(36px,max-content)]");
    const [header] = table.querySelectorAll('[role="row"]');
    expect(header.className).toContain("hidden @min-[540px]/main:grid");
    expect([...header.children].find(cell => cell.textContent === "Trigger")!.className).toContain("hidden @min-[760px]/main:block");
    // Below 760 px the trigger rides on the name's second line instead.
    expect(tableRows()[1].querySelector('[role="cell"]')!.textContent).toContain("Fridays at 16:00");
  });
});
