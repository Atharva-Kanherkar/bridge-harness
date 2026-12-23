// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reduceConversation } from "../conversation";
import type { AgentEvent, AutoSandboxOffer } from "../types";
import { AutoPlanCard } from "./AutoPlanCard";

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

let nextId = 1;
function event(kind: string, fields: Partial<AgentEvent> = {}): AgentEvent {
  const id = nextId++;
  return { id, sessionId: "s1", sequence: id, kind, title: null, text: null, status: null, role: "system", itemId: null, data: {}, createdAt: "2026-12-23T12:00:00Z", ...fields } as AgentEvent;
}

const proposed = () => event("auto.plan_proposed", {
  itemId: "auto-plan:p1", status: "pending", text: "Add due dates",
  data: { planId: "p1", summary: "Add due dates", steps: ["Add due.js"], verificationChecklist: ["Tests pass"], revision: 1, executionMode: "direct" },
});
const approved = () => event("auto.plan_approved", {
  itemId: "auto-plan:p1", status: "approved",
  data: { planId: "p1", revision: 1, executionMode: "direct", runsIn: "closedSandbox", sandbox: { sites: [], install: [], uncommittedFiles: 0 } },
});
const stage = (runId: string, name: string) => event("auto.run_stage", { itemId: `auto-run:${runId}`, status: "running", data: { runId, planId: "p1", stage: name } });
const completed = (runId: string, data: Record<string, unknown> = {}) => event("auto.run_completed", {
  itemId: `auto-run:${runId}`, status: "completed", text: "The run finished.", data: { runId, planId: "p1", status: "completed", branch: `bridge/auto-${runId}`, ...data },
});

const offer = (over: Partial<AutoSandboxOffer> = {}): AutoSandboxOffer => ({
  setup: { sites: ["registry.npmjs.org"], install: ["npm ci"] }, remembered: false, uncommittedFiles: 0, ...over,
});

type Props = Parameters<typeof AutoPlanCard>[0];
async function show(events: AgentEvent[], props: Partial<Props> = {}) {
  const items = reduceConversation(events);
  await act(async () => root.render(<>{items.map(item => <AutoPlanCard key={item.key} item={item} {...props} />)}</>));
  return items;
}

const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(found => found.textContent?.includes(label))!;
const click = (label: string) => act(async () => button(label).click());
const cards = () => [...container.querySelectorAll('[data-slot="auto-plan-card"]')];

async function type(field: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("choosing where a plan runs", () => {
  it("picks the closed sandbox and approves with what the card shows", async () => {
    const onApprove = vi.fn();
    await show([proposed()], { onApprove, onLoadSandbox: async () => offer({ uncommittedFiles: 2 }) });
    expect(button("Closed sandbox").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("npm ci");
    expect(container.textContent).toContain("registry.npmjs.org");
    expect(container.textContent).toContain("2 uncommitted files stay out.");
    await click("Approve & Run");
    expect(onApprove).toHaveBeenCalledWith("p1", { sites: ["registry.npmjs.org"], install: ["npm ci"] });
  });

  it("sends no sandbox for This Mac", async () => {
    const onApprove = vi.fn();
    await show([proposed()], { onApprove, onLoadSandbox: async () => offer() });
    await click("This Mac");
    expect(container.textContent).not.toContain("npm ci");
    expect(container.textContent).toContain("full access");
    await click("Approve & Run");
    expect(onApprove.mock.calls).toEqual([["p1"]]);
  });

  it("says why there is no sandbox and picks This Mac", async () => {
    await show([proposed()], { onApprove: vi.fn(), onLoadSandbox: async () => offer({ unavailable: "Only Claude Code can work in a closed sandbox for now." }) });
    expect(button("Closed sandbox").disabled).toBe(true);
    expect(button("This Mac").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Only Claude Code can work");
  });

  it("waits for the answer before it can be approved", async () => {
    let answer: (found: AutoSandboxOffer) => void = () => undefined;
    const onLoadSandbox = () => new Promise<AutoSandboxOffer>(resolve => { answer = resolve; });
    await show([proposed()], { onApprove: vi.fn(), onLoadSandbox });
    expect(button("Approve & Run").disabled).toBe(true);
    await act(async () => answer(offer()));
    expect(button("Approve & Run").disabled).toBe(false);
  });

  it("offers This Mac when the question fails", async () => {
    const onApprove = vi.fn();
    await show([proposed()], { onApprove, onLoadSandbox: async () => { throw new Error("The host is too old"); } });
    expect(container.textContent).toContain("The host is too old");
    await click("Approve & Run");
    expect(onApprove.mock.calls).toEqual([["p1"]]);
  });

  it("keeps edits after a refused approval and sends them again", async () => {
    const onApprove = vi.fn().mockRejectedValueOnce(new Error("`bad site` is not a site"));
    const onLoadSandbox = async () => offer();
    const events = [proposed()];
    await show(events, { onApprove, onLoadSandbox });
    await click("Edit");
    const [install, sites] = container.querySelectorAll("textarea");
    await type(install, "npm ci --ignore-scripts\n\n  npm run build  ");
    await type(sites, "registry.npmjs.org\nfonts.gstatic.com");
    await click("Approve & Run");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("is not a site");
    expect(container.querySelector("textarea")!.value).toContain("--ignore-scripts");
    await click("Approve & Run");
    const setup = { install: ["npm ci --ignore-scripts", "npm run build"], sites: ["registry.npmjs.org", "fonts.gstatic.com"] };
    expect(onApprove.mock.calls).toEqual([["p1", setup], ["p1", setup]]);
  });

  it("asks nothing for a plan that is read-only or already approved", async () => {
    const onLoadSandbox = vi.fn(async () => offer());
    await show([proposed()], { readOnly: true, onLoadSandbox });
    await show([proposed(), approved()], { onLoadSandbox });
    expect(onLoadSandbox).not.toHaveBeenCalled();
  });
});

describe("a sandbox run on the card", () => {
  it("shows the current stage and can be cancelled", async () => {
    const onCancel = vi.fn();
    const items = await show([proposed(), approved(), stage("r1", "installing"), stage("r1", "working")], { onCancel });
    expect(items).toHaveLength(1);
    expect(container.textContent).toContain("The agent is working offline");
    expect(container.textContent).not.toContain("Installing the repository");
    await click("Cancel");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("never draws a stage it does not know as an unknown item", async () => {
    const items = await show([proposed(), approved(), stage("r1", "polishing")]);
    expect(items.map(item => item.type)).toEqual(["auto-plan"]);
    expect(container.textContent).toContain("working offline");
  });

  it("stops showing a stage when the run is cancelled", async () => {
    await show([proposed(), approved(), stage("r1", "working"), event("auto.run_cancelled", { itemId: "auto-plan:p1", status: "cancelled", text: "Auto run was cancelled.", data: { planId: "p1" } })]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].getAttribute("data-auto-run-outcome")).toBe("cancelled");
    expect(container.textContent).not.toContain("working offline");
  });

  it("draws one card when the same cancel arrives twice", async () => {
    const cancel = () => event("auto.run_cancelled", { itemId: "auto-plan:p1", status: "cancelled", text: "Auto run was cancelled.", data: { planId: "p1" } });
    await show([proposed(), approved(), stage("r1", "working"), completed("r1"), stage("r2", "working"), cancel(), cancel()]);
    expect(cards()).toHaveLength(2);
    expect(cards()[1].getAttribute("data-auto-run-outcome")).toBe("cancelled");
  });

  it("gives a reply's run its own card and keeps the first result", async () => {
    await show([
      proposed(), approved(), stage("r1", "working"), completed("r1"),
      event("message.completed", { role: "user", itemId: "u2", status: "completed", text: "Also add tests" }),
      stage("r2", "working"), completed("r2"),
    ].filter(Boolean));
    const shown = cards().filter(card => card.hasAttribute("data-auto-run-outcome"));
    expect(shown.map(card => card.textContent?.match(/bridge\/auto-r\d/)?.[0])).toEqual(["bridge/auto-r1", "bridge/auto-r2"]);
  });

  it("reports what did not work", async () => {
    await show([proposed(), approved(), completed("r1", {
      deliveryError: "GitHub refused the push",
      closedNetwork: { failedInstalls: [{ command: "npm run build", exitCode: 2 }, { command: "make", exitCode: null }], blocked: [{ host: "fonts.googleapis.com", code: "x", times: 2 }], refused: 2 },
    })]);
    const report = container.querySelector('[data-slot="auto-run-report"]')!.textContent;
    expect(report).toContain("No pull request: GitHub refused the push");
    expect(report).toContain("npm run build (exit code 2)");
    expect(report).toContain("make (ran out of time)");
    expect(report).toContain("fonts.googleapis.com");
  });

  it("has no report when everything worked", async () => {
    await show([proposed(), approved(), completed("r1", { closedNetwork: { failedInstalls: [], blocked: [], refused: 0 } })]);
    expect(container.querySelector('[data-slot="auto-run-report"]')).toBeNull();
  });
});
