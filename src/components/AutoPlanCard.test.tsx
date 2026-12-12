// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoPlanCard } from "./AutoPlanCard";
import { normalizeAgentEvent, normalizeSessionEntry } from "../transcript/codec";
import { reduceConversation } from "../conversation";
import { reduceTranscript } from "../transcript/reducer";
import { asWireKind } from "../transcript/wire";
import type { ConversationItem } from "../transcript/item";
import type { AgentEvent, SessionEntry } from "../types";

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
});

function makeItem(overrides: Partial<ConversationItem> = {}): ConversationItem {
  return {
    key: "auto-plan:plan-1",
    eventId: 1,
    sequence: 1,
    turn: 1,
    type: "auto-plan",
    role: "assistant",
    title: "Plan & checklist (v1)",
    text: "Ship Auto mode plan gate",
    status: "pending",
    createdAt: "2026-12-07T00:00:00.000Z",
    data: {
      planId: "plan-1",
      summary: "Ship Auto mode plan gate",
      steps: ["Inspect repository", "Implement plan gate"],
      verificationChecklist: ["Build succeeds", "Tests pass"],
      revision: 1,
      executionMode: "orchestrator",
    },
    ...overrides,
  };
}

function buttonByText(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(label));
}

describe("AutoPlanCard", () => {
  it("renders summary, revision pill, execution mode badge, steps, and verification checklist", () => {
    act(() => root.render(<AutoPlanCard item={makeItem()} onApprove={vi.fn()} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));
    const card = container.querySelector('[data-slot="auto-plan-card"]')!;
    expect(card.getAttribute("data-auto-plan-status")).toBe("pending");
    expect(card.getAttribute("data-auto-plan-revision")).toBe("1");
    expect(card.textContent).toContain("v1");
    expect(card.textContent).toContain("Orchestrator");
    expect(card.textContent).toContain("Ship Auto mode plan gate");
    expect(card.textContent).toContain("Inspect repository");
    expect(card.textContent).toContain("Implement plan gate");
    expect(card.textContent).toContain("Build succeeds");
    expect(card.textContent).toContain("Tests pass");
  });

  it("renders Direct mode badge and revision feedback callout", () => {
    const item = makeItem({
      data: {
        planId: "plan-2",
        summary: "Ship Auto mode plan gate",
        steps: ["Step 1"],
        verificationChecklist: ["Check 1"],
        revision: 2,
        executionMode: "direct",
        feedback: "Keep it single-commit",
      },
    });
    act(() => root.render(<AutoPlanCard item={item} onApprove={vi.fn()} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));
    expect(container.textContent).toContain("v2");
    expect(container.textContent).toContain("Direct");
    expect(container.textContent).toContain("Keep it single-commit");
  });

  it("invokes approve, request changes, and cancel callbacks", async () => {
    const onApprove = vi.fn().mockResolvedValue(undefined);
    const onRequestChanges = vi.fn();
    const onCancel = vi.fn().mockResolvedValue(undefined);
    act(() => root.render(<AutoPlanCard item={makeItem()} onApprove={onApprove} onRequestChanges={onRequestChanges} onCancel={onCancel} />));

    act(() => { buttonByText("Request changes")!.click(); });
    expect(onRequestChanges).toHaveBeenCalledWith("plan-1", 1);

    await act(async () => { buttonByText("Approve & Run")!.click(); });
    expect(onApprove).toHaveBeenCalledWith("plan-1");

    await act(async () => { buttonByText("Cancel")!.click(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("surfaces async approval errors inline without crashing", async () => {
    const onApprove = vi.fn().mockRejectedValue(new Error("Stale plan revision"));
    act(() => root.render(<AutoPlanCard item={makeItem()} onApprove={onApprove} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));

    await act(async () => { buttonByText("Approve & Run")!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Stale plan revision");
  });

  it("shows unattended footer when approved and hides action buttons", () => {
    const item = makeItem({
      status: "approved",
      data: {
        ...makeItem().data,
        nonInteractive: true,
      },
    });
    act(() => root.render(<AutoPlanCard item={item} onApprove={vi.fn()} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));
    expect(buttonByText("Approve & Run")).toBeUndefined();
    expect(container.textContent).toContain("Running end-to-end with no further prompts");
  });

  it("hides action buttons when read-only, superseded, or cancelled", () => {
    for (const props of [
      { item: makeItem(), readOnly: true },
      { item: makeItem({ status: "superseded" }) },
      { item: makeItem({ status: "cancelled" }) },
    ]) {
      act(() => root.render(<AutoPlanCard {...props} onApprove={vi.fn()} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));
      expect(buttonByText("Approve & Run")).toBeUndefined();
      expect(buttonByText("Request changes")).toBeUndefined();
      expect(buttonByText("Cancel")).toBeUndefined();
    }
  });

  it("renders structured goalSpec with goal kind badge, typed evidence requests, hints, and resource summary", () => {
    const item = makeItem({
      data: {
        planId: "plan-ml",
        summary: "Train classifier baseline",
        steps: ["Prepare dataset", "Train across 3 seeds"],
        revision: 1,
        executionMode: "direct",
        goalSpec: {
          goalKind: "ml_model",
          deliverables: [
            { id: "weights", kind: "model_weights", path: "artifacts/model.pt", inGit: false },
          ],
          evidence: [
            {
              id: "acc",
              criterion: "Held-out accuracy across 3 seeds",
              kinds: ["metrics", "plot", "reproduce_script"],
              hint: "Save table to results/metrics.json",
            },
          ],
          resources: {
            cpus: 8,
            memoryMib: 16384,
            diskGib: 64,
            gpu: { kind: "cuda", count: 1, minVramGib: 24 },
            maxWallClockSecs: 7200,
          },
        },
      },
    });
    act(() => root.render(<AutoPlanCard item={item} onApprove={vi.fn()} onRequestChanges={vi.fn()} onCancel={vi.fn()} />));
    const text = container.textContent ?? "";
    expect(text).toContain("ml model");
    expect(text).toContain("Evidence requests");
    expect(text).toContain("Held-out accuracy across 3 seeds");
    expect(text).toContain("metrics");
    expect(text).toContain("plot");
    expect(text).toContain("reproduce script");
    expect(text).toContain("Save table to results/metrics.json");
    expect(text).not.toContain("8 CPU");
    expect(text).not.toContain("16 GiB RAM");
    expect(text).not.toContain("64 GiB disk");
    expect(text).not.toContain("2h limit");
  });
});

describe("AutoPlanCard run outcome", () => {
  function approvedWith(outcome: Record<string, unknown> | undefined, overrides: Partial<ConversationItem> = {}) {
    return makeItem({
      status: "approved",
      data: { ...makeItem().data, nonInteractive: true, ...(outcome ? { outcome } : {}) },
      ...overrides,
    });
  }
  const card = () => container.querySelector('[data-slot="auto-plan-card"]')!;
  const badge = () => card().querySelector('[data-slot="badge"]');

  it.each([
    ["completed", "Completed", "The approved plan ran to the end."],
    ["timed_out", "Timed out", "The Auto run ran out of time."],
    ["cancelled", "Cancelled", "The Auto run was cancelled."],
  ])("shows a %s outcome with its label and sentence", (status, label, text) => {
    act(() => root.render(<AutoPlanCard item={approvedWith({ status, text })} />));
    expect(card().getAttribute("data-auto-run-outcome")).toBe(status);
    expect(badge()?.textContent).toBe(label);
    expect(card().textContent).toContain(text);
    expect(card().textContent).not.toContain("Approved · unattended");
    expect(card().textContent).not.toContain("Running end-to-end with no further prompts");
    expect(buttonByText("Approve & Run")).toBeUndefined();
  });

  it("gives each outcome its own tone", () => {
    const tones: Record<string, string> = { completed: "text-success", failed: "text-destructive", timed_out: "text-warning", cancelled: "text-muted-foreground" };
    for (const [status, tone] of Object.entries(tones)) {
      act(() => root.render(<AutoPlanCard item={approvedWith({ status, text: "x" })} />));
      expect(badge()?.className).toContain(tone);
    }
  });

  it("shows a failed run's error rather than its sentence", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({ status: "failed", text: "Auto run failed", error: "adapter exited with status 1" })} />));
    expect(badge()?.textContent).toBe("Failed");
    expect(card().textContent).toContain("adapter exited with status 1");
    expect(card().textContent).not.toContain("Auto run failed");
  });

  it("falls back to the text, then a default, for a failed run with no error", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({ status: "failed", text: "Sandbox lost" })} />));
    expect(card().textContent).toContain("Sandbox lost");
    act(() => root.render(<AutoPlanCard item={approvedWith({ status: "failed", text: "" })} />));
    expect(card().textContent).toContain("The Auto run failed.");
  });

  it("shows the run's branch when it has one", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({ status: "completed", text: "Opened draft PR #12", branch: "auto/run-9" })} />));
    expect(card().textContent).toContain("auto/run-9");
    expect(card().textContent).toContain("Opened draft PR #12");
  });

  it("renders commits, clickable https PR chip, and host-observed command counts without claiming verified", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({
      status: "completed",
      text: "The run finished.",
      branch: "auto/dark-mode",
      commitsAhead: 2,
      prNumber: 42,
      prUrl: "https://github.com/acme/repo/pull/42",
      commandsPassed: 3,
      commandsFailed: 1,
    })} />));
    expect(card().textContent).toContain("auto/dark-mode");
    expect(card().textContent).toContain("2 commits");
    expect(card().textContent).toContain("3 passed, 1 failed");
    expect(card().textContent?.toLowerCase()).not.toContain("verified");
    const link = card().querySelector<HTMLAnchorElement>("a[href='https://github.com/acme/repo/pull/42']");
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain("PR #42");
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noreferrer");
  });

  it("drops unsafe non-http PR URL schemes", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({
      status: "completed",
      text: "Done",
      prNumber: 7,
      prUrl: "javascript:alert(1)",
    })} />));
    expect(card().querySelector("a")).toBeNull();
  });

  it("ignores an outcome whose status it does not know", () => {
    act(() => root.render(<AutoPlanCard item={approvedWith({ status: "exploded", text: "?" })} />));
    expect(card().getAttribute("data-auto-run-outcome")).toBeNull();
    expect(badge()).toBeNull();
    expect(card().textContent).toContain("Approved · unattended");
  });

  it("renders a run marker with no plan as a compact Auto run row", () => {
    const marker = makeItem({
      key: "auto-run:run-1",
      title: "Auto run completed",
      text: "The approved plan ran to the end.",
      status: "approved",
      data: { planId: "", summary: "", steps: [], verificationChecklist: [], revision: 0, executionMode: "direct", outcome: { status: "completed", text: "The approved plan ran to the end." } },
    });
    act(() => root.render(<AutoPlanCard item={marker} />));
    expect(card().getAttribute("aria-label")).toBe("Auto run status");
    expect(card().querySelector("header b")?.textContent).toBe("Auto run");
    expect(badge()?.textContent).toBe("Completed");
    // The sentence appears once, in the footer, not again as a summary.
    expect(card().textContent?.split("The approved plan ran to the end.").length).toBe(2);
    expect(card().textContent).not.toContain("Direct");
  });

  it("renders an outcome decoded from a durable entry end to end", () => {
    const items = reduceTranscript([
      normalizeAgentEvent({
        id: 1, sessionId: "s1", sequence: 1, protocolVersion: 1, kind: asWireKind("auto.plan_approved"),
        itemId: "auto-plan:p1", role: "assistant", status: "approved", title: null, text: null,
        data: { planId: "p1", revision: 1, executionMode: "direct", nonInteractive: true }, providerMeta: {}, createdAt: "2026-12-08T00:00:01.000Z",
      })!,
      normalizeSessionEntry({
        id: "e2", sessionId: "s1", parentEntryId: null, sequence: 2, semanticSchemaVersion: 2, kind: "auto.run_completed",
        payload: { itemId: "auto-run:r1", role: "system", title: "Auto run failed", status: "failed", text: "boom", data: { runId: "r1", status: "failed", source: "host", planId: "p1", previousState: "running", error: "boom", turnId: null } },
        providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-12-08T00:00:02.000Z",
      })!,
    ]);
    expect(items).toHaveLength(1);
    act(() => root.render(<AutoPlanCard item={items[0]} />));
    expect(card().getAttribute("data-auto-run-outcome")).toBe("failed");
    expect(card().textContent).toContain("boom");
  });
});

describe("Auto plan transcript codec & reducer", () => {
  const live = (kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
    id: 1,
    sessionId: "s1",
    sequence: 1,
    protocolVersion: 1,
    kind: asWireKind(kind),
    itemId: null,
    role: null,
    status: null,
    title: null,
    text: null,
    data: {},
    providerMeta: {},
    createdAt: "2026-12-07T00:00:01.000Z",
    ...overrides,
  });

  const durable = (kind: string, payload: Record<string, unknown>, overrides: Partial<SessionEntry> = {}): SessionEntry => ({
    id: "e1",
    sessionId: "s1",
    parentEntryId: null,
    sequence: 1,
    semanticSchemaVersion: 2,
    kind,
    payload,
    providerEventId: null,
    contextVisibility: "eligible",
    tokenEstimate: null,
    createdAt: "2026-12-07T00:00:01.000Z",
    ...overrides,
  });

  it("decodes live auto.plan_* events, supersedes prior revisions, and records approval", () => {
    const events: AgentEvent[] = [
      live("auto.plan_proposed", {
        id: 1,
        sequence: 1,
        itemId: "auto-plan:p1",
        role: "assistant",
        title: "Plan & checklist (v1)",
        status: "pending",
        text: "Add toggle",
        data: {
          planId: "p1",
          summary: "Add toggle",
          steps: ["Step A"],
          verificationChecklist: ["Check A"],
          revision: 1,
          executionMode: "direct",
        },
      }),
      live("auto.plan_proposed", {
        id: 2,
        sequence: 2,
        itemId: "auto-plan:p2",
        role: "assistant",
        title: "Plan & checklist (v2)",
        status: "pending",
        text: "Add toggle + tests",
        data: {
          planId: "p2",
          previousPlanId: "p1",
          feedback: "Include tests",
          summary: "Add toggle + tests",
          steps: ["Step A", "Step B"],
          verificationChecklist: ["Check A", "Check B"],
          revision: 2,
          executionMode: "direct",
        },
        createdAt: "2026-12-07T00:00:02.000Z",
      }),
      live("auto.plan_approved", {
        id: 3,
        sequence: 3,
        itemId: "auto-plan:p2",
        role: "assistant",
        title: "Plan v2 approved",
        status: "approved",
        text: "Approved",
        data: {
          planId: "p2",
          revision: 2,
          executionMode: "direct",
          nonInteractive: true,
        },
        createdAt: "2026-12-07T00:00:03.000Z",
      }),
    ];

    const items = reduceConversation(events);
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe("auto-plan");
    expect(items[0].status).toBe("superseded");
    expect(items[1].type).toBe("auto-plan");
    expect(items[1].status).toBe("approved");
    expect(items[1].data.revision).toBe(2);
    expect(items[1].data.nonInteractive).toBe(true);
    expect(items[1].data.feedback).toBe("Include tests");
  });

  it("decodes durable session entries and marks pending plan cancelled", () => {
    const proposed = durable("auto.plan_proposed", {
      itemId: "auto-plan:p1",
      role: "assistant",
      title: "Plan & checklist (v1)",
      status: "pending",
      text: "Refactor router",
      data: {
        planId: "p1",
        summary: "Refactor router",
        steps: ["Read router"],
        verificationChecklist: ["Run vitest"],
        revision: 1,
        executionMode: "orchestrator",
      },
    });
    const cancelled = durable("auto.run_cancelled", {
      itemId: "auto-plan:p1",
      role: "system",
      title: "Auto run cancelled",
      status: "cancelled",
      text: "Cancelled by user",
      data: { planId: "p1" },
    }, { id: "e2", parentEntryId: "e1", sequence: 2, createdAt: "2026-12-07T00:00:02.000Z" });

    const decoded = [proposed, cancelled].map(entry => {
      const event = normalizeSessionEntry(entry);
      expect(event).not.toBeNull();
      return event!;
    });
    const items = reduceTranscript(decoded);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("auto-plan");
    expect(items[0].status).toBe("cancelled");
    expect(items[0].data.steps).toEqual(["Read router"]);
    expect(normalizeAgentEvent(live("auto.run_cancelled", {
      id: 9,
      sequence: 9,
      itemId: "auto-plan:p1",
      role: "system",
      title: "Auto run cancelled",
      status: "cancelled",
      text: "Cancelled",
      data: { planId: "p1" },
    }))?.type).toBe("auto.run_cancelled");
  });

  it("preserves goalSpec through live normalization and reduction", () => {
    const goalSpec = {
      goalKind: "research_document",
      deliverables: [{ id: "paper", kind: "document", path: "paper.pdf", inGit: true }],
      evidence: [{ id: "cite", criterion: "All citations verified", kinds: ["citation_report", "document"], hint: "BibTeX check" }],
      resources: { cpus: 4, memoryMib: 4096, diskGib: 20, maxWallClockSecs: 3600 },
    };
    const items = reduceConversation([
      live("auto.plan_proposed", {
        id: 10,
        sequence: 10,
        itemId: "auto-plan:p-doc",
        role: "assistant",
        title: "Plan & evidence (v1)",
        status: "pending",
        text: "Draft survey paper",
        data: {
          planId: "p-doc",
          summary: "Draft survey paper",
          steps: ["Collect sources", "Compile LaTeX"],
          goalSpec,
          revision: 1,
          executionMode: "orchestrator",
        },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].data.goalSpec).toEqual(goalSpec);
  });

  it("renders planning state with read-only note and cancel action, without approve button", async () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const item = makeItem({
      status: "planning",
      title: "Drafting plan",
      text: "Reading repository files to write a tailored plan (read-only)",
      data: {
        planId: "plan-draft",
        summary: "Reading repository files to write a tailored plan (read-only)",
        goal: "Add timeline page",
        steps: [],
        verificationChecklist: [],
        revision: 1,
        executionMode: "direct",
      },
    });
    act(() => root.render(<AutoPlanCard item={item} onApprove={vi.fn()} onCancel={onCancel} />));
    const card = container.querySelector('[data-slot="auto-plan-card"]')!;
    expect(card.getAttribute("data-auto-plan-status")).toBe("planning");
    expect(card.textContent).toContain("Drafting plan");
    // The wait is drawn by the skeleton dot, not a spinner.
    expect(card.querySelector("[data-skeleton-dot]")).not.toBeNull();
    expect(card.textContent).toContain("Read-only pass");
    expect(buttonByText("Approve & Run")).toBeUndefined();
    await act(async () => { buttonByText("Cancel")!.click(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders failed state with error alert and invokes onRetry with feedback or goal", async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const item = makeItem({
      status: "failed",
      title: "Plan failed",
      text: "Missing auto-plan JSON block.",
      data: {
        planId: "plan-fail",
        summary: "Missing auto-plan JSON block.",
        error: "Missing auto-plan JSON block.",
        goal: "Add dark mode",
        feedback: "Use CSS tokens only",
        steps: [],
        verificationChecklist: [],
        revision: 2,
        executionMode: "direct",
      },
    });
    act(() => root.render(<AutoPlanCard item={item} onRetry={onRetry} onCancel={onCancel} />));
    const card = container.querySelector('[data-slot="auto-plan-card"]')!;
    expect(card.getAttribute("data-auto-plan-status")).toBe("failed");
    expect(card.textContent).toContain("Plan failed");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Missing auto-plan JSON block.");
    await act(async () => { buttonByText("Retry")!.click(); });
    expect(onRetry).toHaveBeenCalledWith("Use CSS tokens only");
    await act(async () => { buttonByText("Cancel")!.click(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("reconciles auto.plan_planning into auto.plan_proposed at the bottom of the research turn with no duplicates and strips closed auto-plan fences", () => {
    const items = reduceConversation([
      live("message.completed", {
        id: 1,
        sequence: 1,
        itemId: "u1",
        role: "user",
        status: "completed",
        text: "Add dark mode",
      }),
      live("auto.plan_planning", {
        id: 2,
        sequence: 2,
        itemId: "auto-plan:p1",
        role: "assistant",
        title: "Drafting plan",
        status: "planning",
        text: "Reading repository files…",
        data: { planId: "p1", revision: 1, executionMode: "direct", goal: "Add dark mode" },
      }),
      live("message.completed", {
        id: 3,
        sequence: 3,
        itemId: "a1",
        role: "assistant",
        status: "completed",
        text: "Checked `src/theme.ts`.\n\n```auto-plan\n{\"summary\":\"Add dark mode\",\"steps\":[\"Edit src/theme.ts\"],\"verificationChecklist\":[\"bun run build\"]}\n```",
      }),
      live("auto.plan_proposed", {
        id: 4,
        sequence: 4,
        itemId: "auto-plan:p1",
        role: "assistant",
        title: "Plan & checklist (v1)",
        status: "pending",
        text: "Add dark mode",
        data: {
          planId: "p1",
          summary: "Add dark mode",
          steps: ["Edit src/theme.ts"],
          verificationChecklist: ["bun run build"],
          revision: 1,
          executionMode: "direct",
        },
      }),
    ]);
    const planCards = items.filter(entry => entry.type === "auto-plan");
    expect(planCards).toHaveLength(1);
    expect(planCards[0].status).toBe("pending");
    expect(planCards[0].sequence).toBe(4);
    // Final card sits after the assistant's research summary, with raw JSON fence stripped.
    expect(items[items.length - 1].type).toBe("auto-plan");
    const reply = items.find(entry => entry.type === "message" && entry.role === "assistant")!;
    expect(reply.text).toBe("Checked `src/theme.ts`.");
  });

  it("cancels in-flight planning cards on auto.run_cancelled and settles failed planning cards", () => {
    const failed = reduceConversation([
      live("auto.plan_planning", {
        id: 1,
        sequence: 1,
        itemId: "auto-plan:p-err",
        role: "assistant",
        status: "planning",
        text: "Reading repo…",
        data: { planId: "p-err", revision: 1, executionMode: "direct", goal: "Ship search" },
      }),
      live("auto.plan_failed", {
        id: 2,
        sequence: 2,
        itemId: "auto-plan:p-err",
        role: "assistant",
        title: "Plan failed",
        status: "failed",
        text: "Provider error",
        data: { planId: "p-err", revision: 1, executionMode: "direct", goal: "Ship search", error: "Provider error" },
      }),
    ]);
    expect(failed).toHaveLength(1);
    expect(failed[0].status).toBe("failed");
    expect(failed[0].data.error).toBe("Provider error");

    const cancelled = reduceConversation([
      live("auto.plan_planning", {
        id: 3,
        sequence: 3,
        itemId: "auto-plan:p-stop",
        role: "assistant",
        status: "planning",
        text: "Reading repo…",
        data: { planId: "p-stop", revision: 1, executionMode: "direct", goal: "Ship search" },
      }),
      live("auto.run_cancelled", {
        id: 4,
        sequence: 4,
        itemId: "auto-plan:p-stop",
        role: "system",
        status: "cancelled",
        text: "Cancelled",
        data: { planId: "p-stop" },
      }),
    ]);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].status).toBe("cancelled");
  });
});
