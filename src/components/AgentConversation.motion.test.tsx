// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";

// The static suite covers what the transcript renders. This one covers how it
// moves: what stays mounted while it leaves, and what is swapped rather than
// overwritten. `skipAnimations` collapses the frames, so every assertion is
// about lifecycle and structure — never about a computed style mid-flight.

const session: Session = {
  id: "s", workspaceId: "w", harness: "codex", label: "Orchestrator", status: "working",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh",
  continuationFidelity: "native", kind: "orchestrator",
} as Session;

const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {},
  createdAt: "now", ...overrides,
});

const command = (overrides: Partial<AgentEvent> = {}) => event(1, "command.completed", {
  // A plain shell command: build and test runs draw as check rows instead.
  title: "bun run migrate",
  data: { type: "commandExecution", command: "bun run migrate", durationMs: 3000, aggregatedOutput: "92 rows\n0 skipped" },
  ...overrides,
});

let host: HTMLDivElement;
let root: Root;

function mount(events: AgentEvent[], props: Record<string, unknown> = {}) {
  act(() => {
    root.render(<AgentConversation session={session} events={events} onResolve={() => {}} {...props} />);
  });
}

/** Let Framer's frame loop run so finished exits actually unmount. */
async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 40));
  });
}

const buttonWith = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(text));

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
});

describe("transcript entrances", () => {
  it("keeps the rows already on screen when one more arrives", () => {
    const first = event(1, "message.completed", { role: "user", text: "Fix the drift measurement" });
    mount([first]);
    const before = host.querySelector('[class*="ml-auto"]');
    expect(before).not.toBeNull();

    mount([first, event(2, "message.completed", { role: "assistant", text: "On it." })]);
    // Same node, not a remount: an arriving row must not restart the entrance of
    // what is already there.
    expect(host.querySelector('[class*="ml-auto"]')).toBe(before);
  });
});

describe("tool row disclosure", () => {
  async function openGroup() {
    mount([command()]);
    const summary = buttonWith("Ran 1 command");
    expect(summary).toBeDefined();
    act(() => summary!.click());
    await settle();
  }

  it("animates a tool row's output open and holds it mounted while it collapses", async () => {
    await openGroup();
    const row = buttonWith("bun run migrate");
    expect(row).toBeDefined();

    act(() => row!.click());
    expect(host.textContent).toContain("92 rows");

    act(() => row!.click());
    // Held for its height transition rather than snapping shut.
    expect(host.textContent).toContain("92 rows");
    await settle();
    expect(host.textContent).not.toContain("92 rows");
  });

  it("animates an activity group closed the same way", async () => {
    await openGroup();
    expect(host.textContent).toContain("bun run migrate");

    const summary = buttonWith("Ran 1 command");
    act(() => summary!.click());
    expect(host.textContent).toContain("bun run migrate");
    await settle();
    expect(host.textContent).not.toContain("bun run migrate");
  });

  it("shows exactly one status glyph, swapped when the run finishes", async () => {
    // A live run stays collapsed and names the step it is on, so the one
    // live glyph on screen is the current step's, not a row's.
    mount([command({ status: "inProgress" })]);
    await settle();
    expect(host.querySelectorAll("[data-skeleton-dot]")).toHaveLength(1);
    expect(host.querySelector(".animate-spin")).toBeNull();

    // Opened by hand, the finished call wears no glyph at all: only running
    // and failed rows earn one.
    mount([command({ status: "completed" })]);
    await settle();
    const summary = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Ran 1 command"));
    await act(async () => summary!.click());
    await settle();
    expect(host.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(host.querySelectorAll("[data-tool-row] .lucide-check")).toHaveLength(0);
  });
});

describe("session switches and optimistic bubbles", () => {
  it("replaces the transcript atomically on a session switch instead of animating every old row out", async () => {
    // Real durations here: the defect this guards is *timing-shaped*. Under
    // skipped animations an unkeyed presence also drops its ghosts between
    // acts, and the regression would be invisible.
    mount([event(1, "message.completed", { role: "user", text: "First session message" })]);
    const next = { ...session, id: "s2" };
    MotionGlobalConfig.skipAnimations = false;
    try {
      // A synchronous switch: the old transcript must not linger through exit
      // frames — keyed presence replaces the tree in one commit. Distinct
      // item ids, so the incoming row is genuinely a different child.
      mount([event(42, "message.completed", { role: "user", text: "Second session message" })], { session: next });
      expect(host.textContent).not.toContain("First session message");
      expect(host.textContent).toContain("Second session message");
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
    await settle();
    expect(host.textContent).not.toContain("First session message");
  });

  it("keeps a later optimistic bubble in place when an earlier one lands as real", async () => {
    const bubblesWith = (text: string) =>
      [...host.querySelectorAll<HTMLElement>('[class*="ml-auto"]')].filter(node => node.textContent === text);
    mount([], { working: true, pendingMessages: [{ text: "alpha" }, { text: "beta" }] });
    const beta = bubblesWith("beta");
    expect(beta).toHaveLength(1);

    // "alpha" becomes a real message in one commit with no leaving ghost below
    // it, while "beta" stays on the exact same DOM node.
    mount([event(1, "message.completed", { role: "user", text: "alpha" })], { pendingMessages: [{ text: "beta" }] });
    expect(bubblesWith("beta")).toHaveLength(1);
    expect(bubblesWith("beta")[0]).toBe(beta[0]);
    expect(bubblesWith("alpha")).toHaveLength(1);
    await settle();
    expect(bubblesWith("alpha")).toHaveLength(1);
    expect(bubblesWith("beta")).toHaveLength(1);
  });

  it("keeps the same DOM node across streaming message.delta and message.completed with an itemId", async () => {
    const delta1 = event(0, "message.delta", { sequence: 0, itemId: "acp-msg-1", role: "assistant", status: "streaming", text: "First line" });
    const delta2 = event(0, "message.delta", { sequence: 0, itemId: "acp-msg-1", role: "assistant", status: "streaming", text: "\nSecond line" });
    const completed = event(10, "message.completed", { sequence: 10, itemId: "acp-msg-1", role: "assistant", status: "completed", text: "First line\nSecond line" });

    MotionGlobalConfig.skipAnimations = false;
    try {
      mount([delta1], { working: true });
      const row = host.querySelector(".md")?.parentElement;
      expect(row).not.toBeNull();

      mount([delta1, delta2], { working: true });
      expect(host.querySelector(".md")?.parentElement).toBe(row);

      mount([delta1, delta2, completed], { working: false });
      expect(host.querySelectorAll(".md")).toHaveLength(1);
      expect(host.querySelector(".md")?.parentElement).toBe(row);
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
    await settle();
    expect(host.querySelectorAll(".md")).toHaveLength(1);
  });
});

describe("pending bubbles", () => {
  const bubblesWith = (text: string) =>
    [...host.querySelectorAll<HTMLElement>('[class*="ml-auto"]')].filter(node => node.textContent === text);

  it("shows a repeat of an earlier turn until a newer turn answers it", async () => {
    const earlier = "2026-10-03T10:00:00.000Z";
    const old = event(1, "message.completed", { role: "user", text: "yes", createdAt: earlier });
    mount([old], { working: true, pendingMessages: [{ text: "yes", after: Date.parse(earlier) }] });
    expect(bubblesWith("yes"), "the earlier turn and the pending repeat").toHaveLength(2);

    const answer = event(2, "message.completed", { role: "user", text: "yes", createdAt: "2026-10-03T10:01:00.000Z" });
    mount([old, answer], { working: true, pendingMessages: [{ text: "yes", after: Date.parse(earlier) }] });
    await settle();
    expect(bubblesWith("yes"), "two real turns and no ghost").toHaveLength(2);
  });

  it("still hides a send with no earlier identical turn as soon as one lands", () => {
    mount([event(1, "message.completed", { role: "user", text: "first time" })], { pendingMessages: [{ text: "first time" }] });
    expect(bubblesWith("first time")).toHaveLength(1);
  });

  const STEER = "Steer · lands after this step";
  const QUEUED = "Queued · sent when this step finishes";
  const captions = () => [...host.querySelectorAll<HTMLElement>("p[data-delivery-caption]")];
  /** The caption sits directly above its bubble, right-aligned. */
  const expectAbove = (caption: HTMLElement, text: string) => {
    expect(caption.className).toContain("justify-end");
    expect(caption.nextElementSibling?.textContent).toBe(text);
    expect(caption.previousElementSibling?.textContent ?? "").not.toBe(text);
  };

  it("says how a mid-turn send was taken", () => {
    mount([], { working: true, pendingMessages: [{ text: "also check the docs", delivery: "steered" }, { text: "then deploy", delivery: "queued" }, { text: "plain" }] });
    expect(host.textContent).toContain(STEER);
    expect(host.textContent).toContain(QUEUED);
    const labels = [...host.querySelectorAll("p")].filter(node => node.textContent === STEER || node.textContent?.startsWith("Queued"));
    expect(labels).toHaveLength(2);
  });

  it("captions an optimistic steer and a queued send above their bubbles", () => {
    mount([], { working: true, pendingMessages: [{ text: "also check the docs", delivery: "steered" }, { text: "then deploy", delivery: "queued" }, { text: "plain" }] });
    const [steer, queued] = captions();
    expect(steer.dataset.deliveryCaption).toBe("steered");
    expect(steer.textContent).toBe(STEER);
    expect(steer.querySelector("svg"), "the ↪ glyph leads the steer caption").not.toBeNull();
    expectAbove(steer, "also check the docs");
    expect(queued.dataset.deliveryCaption).toBe("queued");
    expect(queued.querySelector("svg")).toBeNull();
    expectAbove(queued, "then deploy");
    expect(captions()).toHaveLength(2);
  });

  it("keeps the queued label once the real row replaces the optimistic one", async () => {
    const acknowledged = event(1, "message.completed", { role: "user", text: "then run lint", data: { delivery: "queued" } });
    mount([acknowledged], { working: true, followUps: { waiting: ["legacy"], removed: new Set() }, pendingMessages: [{ text: "then run lint", delivery: "queued" }] });
    await settle();
    expect(bubblesWith("then run lint")).toHaveLength(1);
    expect([...host.querySelectorAll("p")].filter(node => node.textContent === QUEUED)).toHaveLength(1);
    expectAbove(captions()[0], "then run lint");

    // Delivered: the queue let it go, so the note goes too.
    mount([acknowledged], { working: true, followUps: { waiting: [], removed: new Set() } });
    expect(host.textContent).not.toContain(QUEUED);
  });

  it("offers Send now and Remove on a waiting follow-up, and says a removed one was not sent", () => {
    const queued = event(1, "message.completed", { role: "user", text: "then run lint", data: { delivery: "queued", queueId: "q-lint" } });
    const acted: string[] = [];
    const onQueuedFollowUp = (queueId: string, action: string) => acted.push(`${action}:${queueId}`);
    mount([queued], { working: true, followUps: { waiting: ["q-lint"], removed: new Set() }, onQueuedFollowUp });
    act(() => buttonWith("Send now")?.click());
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove this follow-up"]')?.click());
    expect(acted).toEqual(["send:q-lint", "remove:q-lint"]);

    mount([queued], { working: true, followUps: { waiting: [], removed: new Set(["q-lint"]) }, onQueuedFollowUp });
    expect(captions()[0]?.textContent).toBe("Removed · not sent");
    expect(buttonWith("Send now")).toBeUndefined();

    // A read-only history has nothing left to send.
    mount([queued], { working: true, readOnly: true, followUps: { waiting: ["q-lint"], removed: new Set() }, onQueuedFollowUp });
    expect(buttonWith("Send now")).toBeUndefined();
  });

  it("captions an acknowledged steer above its bubble until the step answers", () => {
    const steer = event(1, "message.completed", { role: "user", text: "use the old store", data: { delivery: "steered" } });
    mount([steer], { working: true });
    expect(bubblesWith("use the old store")).toHaveLength(1);
    expect(host.textContent).toContain(STEER);
    expectAbove(captions()[0], "use the old store");
    mount([steer, event(2, "message.completed", { role: "assistant", text: "Switching to the old store." })], { working: true });
    expect(host.textContent).not.toContain(STEER);
  });

  it("draws every image of a send in that send's own bubble", () => {
    mount([], {
      working: true,
      pendingMessages: [
        { text: "two pictures", attachments: ["data:image/png;base64,AAA", "data:image/png;base64,BBB"] },
        { text: "words only" },
        { text: "", attachments: ["data:image/png;base64,CCC"] },
      ],
    });
    const bubbles = [...host.querySelectorAll<HTMLElement>('[class*="ml-auto"]')];
    const withText = (text: string) => bubbles.find(node => node.textContent === text)!;
    expect(withText("two pictures").querySelectorAll("img")).toHaveLength(2);
    expect(withText("words only").querySelectorAll("img")).toHaveLength(0);
    const imageOnly = bubbles.filter(node => node.textContent === "" && node.querySelectorAll("img").length === 1);
    expect(imageOnly).toHaveLength(1);
  });
});

describe("alerts and approvals", () => {  it("gives an error item the alert role and its described title", () => {
    mount([event(1, "error", { status: "failed", text: "Adapter exited with status 1" })]);
    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Adapter exited");
  });

  it("swaps an approval's actions for its outcome when it resolves", async () => {
    const request = event(1, "approval.requested", {
      title: "Push branch", status: "pending", data: { command: "git push" },
    });
    mount([request]);
    expect(buttonWith("Allow once")).toBeDefined();

    mount([request, event(2, "approval.resolved", { data: { requestEventId: 1, decision: "accept" } })]);
    await settle();
    expect(buttonWith("Allow once")).toBeUndefined();
    expect(host.textContent).toContain("Allowed once");
  });

  it("still resolves through the callback it is given", () => {
    const onResolve = vi.fn();
    mount([event(1, "approval.requested", { title: "Push branch", status: "pending", data: { command: "git push" } })], { onResolve });
    // The command under review is content people copy; the decision buttons are not.
    const command = [...host.querySelectorAll("code")].find(code => code.textContent === "git push")!;
    expect(command.closest(".select-none, .select-text")?.classList.contains("select-text")).toBe(true);
    act(() => buttonWith("Allow once")!.click());
    expect(onResolve).toHaveBeenCalledWith(1, "accept");
  });
});
