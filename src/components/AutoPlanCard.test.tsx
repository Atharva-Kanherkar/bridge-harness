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
    expect(text).toContain("8 CPU");
    expect(text).toContain("16 GiB RAM");
    expect(text).toContain("64 GiB disk");
    expect(text).toContain("2h limit");
    expect(text).toContain("1x cuda GPU (24 GiB VRAM)");
  });

  it("edits goalSpec inline and submits updated fields through onReviseSpec", async () => {
    const onReviseSpec = vi.fn().mockResolvedValue(undefined);
    const item = makeItem({
      data: {
        planId: "plan-edit",
        summary: "Analyze sales CSV",
        steps: ["Load CSV", "Compute summary"],
        revision: 1,
        executionMode: "direct",
        goalSpec: {
          goalKind: "data_analysis",
          deliverables: [
            { id: "report", kind: "report", path: "out/report.md", inGit: true },
          ],
          evidence: [
            {
              id: "ev-1",
              criterion: "Summary table generated",
              kinds: ["document"],
              hint: "Check out/report.md",
            },
          ],
          resources: {
            cpus: 4,
            memoryMib: 4096,
            diskGib: 20,
            gpu: null,
            maxWallClockSecs: 3600,
          },
        },
      },
    });
    act(() => root.render(
      <AutoPlanCard
        item={item}
        onApprove={vi.fn()}
        onRequestChanges={vi.fn()}
        onReviseSpec={onReviseSpec}
        onCancel={vi.fn()}
      />,
    ));

    act(() => { buttonByText("Edit spec")!.click(); });
    expect(container.querySelector('[data-slot="auto-goal-spec-editor"]')).not.toBeNull();

    const setInputValue = (el: HTMLInputElement | HTMLSelectElement, value: string) => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    act(() => {
      setInputValue(container.querySelector<HTMLSelectElement>('select[aria-label="Goal kind"]')!, "ml_model");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Deliverable 1 path"]')!, "artifacts/model.pt");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Evidence 1 criterion"]')!, "Held-out F1 >= 0.85");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Sandbox CPUs"]')!, "8");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Sandbox memory MiB"]')!, "8192");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Sandbox disk GiB"]')!, "40");
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Revision note"]')!, "Need more CPU and RAM");
    });

    const inGit = container.querySelector<HTMLInputElement>('input[aria-label="Deliverable 1 in git"]')!;
    act(() => { inGit.click(); });

    const plotChip = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Evidence 1 kinds"] button')]
      .find(btn => btn.textContent === "plot")!;
    act(() => { plotChip.click(); });

    await act(async () => { buttonByText("Save revision")!.click(); });
    expect(onReviseSpec).toHaveBeenCalledTimes(1);
    expect(onReviseSpec).toHaveBeenCalledWith("plan-edit", "Need more CPU and RAM", {
      goalKind: "ml_model",
      deliverables: [
        { id: "report", kind: "report", path: "artifacts/model.pt", inGit: false },
      ],
      evidence: [
        {
          id: "ev-1",
          criterion: "Held-out F1 >= 0.85",
          kinds: ["document", "plot"],
          hint: "Check out/report.md",
        },
      ],
      resources: {
        cpus: 8,
        memoryMib: 8192,
        diskGib: 40,
        gpu: null,
        maxWallClockSecs: 3600,
      },
    });
    expect(container.querySelector('[data-slot="auto-goal-spec-editor"]')).toBeNull();
  });

  it("keeps editor open and surfaces inline error when onReviseSpec fails", async () => {
    const onReviseSpec = vi.fn().mockRejectedValue(new Error("Invalid resource request"));
    const item = makeItem({
      data: {
        planId: "plan-err",
        summary: "Test error handling",
        steps: ["Step 1"],
        revision: 1,
        executionMode: "direct",
        goalSpec: {
          goalKind: "code_change",
          deliverables: [],
          evidence: [{ id: "ev-1", criterion: "Tests pass", kinds: ["test_report"] }],
          resources: { cpus: 4, memoryMib: 4096, diskGib: 20, maxWallClockSecs: 3600 },
        },
      },
    });
    act(() => root.render(
      <AutoPlanCard item={item} onReviseSpec={onReviseSpec} onApprove={vi.fn()} onCancel={vi.fn()} />,
    ));
    act(() => { buttonByText("Edit spec")!.click(); });
    await act(async () => { buttonByText("Save revision")!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Invalid resource request");
    expect(container.querySelector('[data-slot="auto-goal-spec-editor"]')).not.toBeNull();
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
});
