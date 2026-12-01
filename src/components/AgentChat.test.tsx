// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session, SessionEntry, SessionForestSnapshot, WorkerRuntimeRecord } from "../types";
import { AgentChat } from "./AgentChat";
import { agentName } from "./agentIdentity";

// Contract: testing/feat-agents-pane-auto-open.md, agent chat.

const worker = (overrides: Partial<Session> = {}): Session => ({
  id: "w1", workspaceId: "w", harness: "claude", label: "Research · strong", status: "working", startedAt: "2026-09-27T10:00:00Z",
  endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "claude-opus-5-5", restorationMode: "native",
  continuationFidelity: "native", kind: "worker", parentSessionId: "chat", ...overrides,
});
const runtime = (overrides: Partial<WorkerRuntimeRecord> = {}): WorkerRuntimeRecord => ({
  sessionId: "w1", parentSessionId: "chat", lifecycleState: "working", taskFamily: "research", compatibilityKey: "k",
  resultStatus: "pending", retryCount: 0, lastResult: null, ...overrides,
} as WorkerRuntimeRecord);
const entry = (id: string, sequence: number, kind: string, text: string, parentEntryId: string | null = null): SessionEntry => ({
  id, sessionId: "w1", parentEntryId, sequence, semanticSchemaVersion: 2, kind, payload: { text, itemId: id },
  providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-09-27T10:00:00Z",
});
const live = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "w1", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: null, role: null, status: null,
  title: null, text: null, data: {}, providerMeta: {}, createdAt: "2026-09-27T10:00:00Z", ...overrides,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const entries = [entry("u1", 1, "user.message", "Rank the gateway repos"), entry("a1", 2, "assistant.message", "Checking Bifrost first.", "u1")];
  vi.spyOn(bridgeApi, "sessionForestDigest").mockResolvedValue("digest");
  vi.spyOn(bridgeApi, "sessionForest").mockResolvedValue({ entries, head: { activeEntryId: "a1" } } as unknown as SessionForestSnapshot);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount(props: Partial<Parameters<typeof AgentChat>[0]> = {}) {
  await act(async () => {
    root.render(<AgentChat session={worker()} runtime={runtime()} liveEvents={[]} onSteer={async () => undefined} {...props} />);
  });
  await act(async () => { await Promise.resolve(); });
}

describe("AgentChat", () => {
  it("draws the worker's history and live frames as a chat, not a raw feed", async () => {
    const other = live(9, "message.delta", { sessionId: "someone-else", itemId: "x", role: "assistant", text: "not this worker" });
    await mount({ liveEvents: [live(3, "message.delta", { itemId: "a2", role: "assistant", text: "Now agentgateway." }), other] });
    const region = container.querySelector('[role="region"][aria-label="Agent Research · strong"]');
    expect(region).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain("Rank the gateway repos");
    expect(container.textContent).toContain("Checking Bifrost first.");
    expect(container.textContent).toContain("Now agentgateway.");
    expect(container.textContent).not.toContain("not this worker");
    // The old feed printed every frame as a mono line in an ordered list.
    expect(container.querySelector("ol.list-none li p.font-mono")).toBeNull();
  });

  it("offers the steer box while the worker is live", async () => {
    await mount();
    expect(container.querySelector('textarea[aria-label="Steer this worker…"]')).not.toBeNull();
  });

  it("shows the finished notice once the worker has reported", async () => {
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed" }) });
    expect(container.querySelector('textarea[aria-label="Steer this worker…"]')).toBeNull();
    expect(container.textContent).toContain("This worker has finished");
  });

  it("does not offer steering while the worker is checkpointing", async () => {
    await mount({ runtime: runtime({ lifecycleState: "checkpointing" }) });
    expect(container.querySelector('textarea[aria-label="Steer this worker…"]')).toBeNull();
  });

  it("ends a reported worker's chat on its typed result, even when its last word was only the fence", async () => {
    // A compliant worker may answer with nothing but the fence, which the
    // transcript strips. The outcome must still be on screen.
    const fenceOnly = live(4, "message.completed", { itemId: "a3", role: "assistant", status: "completed", text: "```bridge-worker-result\n{\"schemaVersion\":1,\"status\":\"completed\"}\n```" });
    await mount({
      session: worker({ status: "completed" }),
      liveEvents: [fenceOnly],
      runtime: runtime({
        resultStatus: "reported", lifecycleState: "completed",
        lastResult: { status: "completed", summary: "Bifrost ranks first.", filesChanged: ["notes/ranking.md"], tests: [{ command: "bun test", status: "passed" }, { command: "cargo test", status: "failed" }] },
      }),
    });
    const card = container.querySelector('section[aria-label="Worker result"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain("completed");
    expect(card!.textContent).toContain("Bifrost ranks first.");
    expect(card!.textContent).toContain("1 file changed");
    expect(card!.textContent).toContain("notes/ranking.md");
    expect(card!.textContent).toContain("1 of 2 checks failing");
    expect(container.textContent).not.toContain("bridge-worker-result");
  });

  it("shows every typed field of a full result, risks and remaining work before decisions", async () => {
    await mount({
      session: worker({ status: "completed" }),
      runtime: runtime({
        resultStatus: "reported", lifecycleState: "completed",
        lastResult: {
          status: "completed", summary: "Token store migrated.", filesChanged: ["src/auth/store.rs"], tests: [{ command: "cargo test auth", status: "passed" }],
          decisions: ["Kept the old column order readable."], risks: ["A crash mid-run leaves the table half converted."], remainingWork: ["Remove the legacy shim."],
          suggestedNextAction: "follow_up", suggestedRole: "documentation", suggestedTask: "Document the migration.",
        },
      }),
    });
    const card = container.querySelector('section[aria-label="Worker result"]')!;
    const text = card.textContent ?? "";
    for (const heading of ["Risks", "Remaining work", "Decisions", "Suggested next step"]) expect(text).toContain(heading);
    expect(text).toContain("A crash mid-run leaves the table half converted.");
    expect(text).toContain("Remove the legacy shim.");
    expect(text).toContain("Kept the old column order readable.");
    expect(text).toContain("Follow up · documentation worker");
    expect(text).toContain("Document the migration.");
    expect(text.indexOf("Risks")).toBeLessThan(text.indexOf("Decisions"));
    expect(text.indexOf("Remaining work")).toBeLessThan(text.indexOf("Decisions"));
  });

  it("keeps the worker's notes in one section under the summary, with no rule between them", async () => {
    await mount({
      session: worker({ status: "completed" }),
      runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", risks: ["A risk."], remainingWork: ["Some work."], decisions: ["A choice."], suggestedNextAction: "finish" } }),
    });
    const card = container.querySelector('section[aria-label="Worker result"]')!;
    const labels = [...card.querySelectorAll("b")].filter(node => ["Risks", "Remaining work", "Decisions", "Suggested next step"].includes(node.textContent ?? ""));
    expect(labels).toHaveLength(4);
    const section = labels[0]!.parentElement!.parentElement!;
    for (const label of labels) {
      expect(label.parentElement!.parentElement).toBe(section);
      expect(label.parentElement!.className).not.toContain("border-t");
    }
  });

  it("draws no empty headings and no filler for a minimal result", async () => {
    await mount({
      session: worker({ status: "completed" }),
      runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done." } }),
    });
    const text = container.querySelector('section[aria-label="Worker result"]')!.textContent ?? "";
    expect(text).toContain("Done.");
    for (const heading of ["Risks", "Remaining work", "Decisions", "Suggested next step", "None"]) expect(text).not.toContain(heading);
  });

  it("renders no next step for a bare suggested action, and one for a role or a task", async () => {
    const card = async (lastResult: Record<string, unknown>) => {
      await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult }) });
      return container.querySelector('section[aria-label="Worker result"]')!.textContent ?? "";
    };
    expect(await card({ status: "completed", summary: "Done.", suggestedNextAction: "follow_up" })).not.toContain("Suggested next step");
    expect(await card({ status: "completed", summary: "Done.", suggestedNextAction: "follow_up", suggestedRole: "verification" })).toContain("Follow up · verification worker");
    expect(await card({ status: "completed", summary: "Done.", suggestedTask: "Check the guard." })).toContain("Check the guard.");
  });

  it("shows a finish suggestion alone, without a role or task", async () => {
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", suggestedNextAction: "finish" } }) });
    const text = container.querySelector('section[aria-label="Worker result"]')!.textContent ?? "";
    expect(text).toContain("Suggested next step");
    expect(text).toContain("Finish");
  });

  it("gives each check command a tooltip with the full command", async () => {
    const command = "bunx vitest run src/components/ComposerPill.test.tsx --reporter=verbose";
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", tests: [{ command, status: "passed" }] } }) });
    expect(container.querySelector('section[aria-label="Worker result"] li span[data-tip]')!.getAttribute("data-tip")).toBe(command);
  });

  it("words a skipped check neutrally and gives it no green icon", async () => {
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", tests: [{ command: "bun test", status: "passed" }, { command: "slow suite", status: "skipped" }, { command: "odd", status: "weird" }] } }) });
    const card = container.querySelector('section[aria-label="Worker result"]')!;
    expect(card.textContent).toContain("1 check passing · 1 skipped · 1 unknown");
    const rows = [...card.querySelectorAll("li")];
    expect(rows[0]!.querySelector("svg")!.getAttribute("class")).toContain("text-success");
    expect(rows[1]!.querySelector("svg")!.getAttribute("class")).not.toContain("text-success");
    expect(rows[2]!.querySelector("svg")!.getAttribute("class")).not.toContain("text-success");
  });

  it("folds a long list and keeps worker text wrapping", async () => {
    const risks = Array.from({ length: 7 }, (_, index) => `risk ${index}`);
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", risks, decisions: ["one"] } }) });
    const card = container.querySelector('section[aria-label="Worker result"]')!;
    expect([...card.querySelectorAll("details summary")].map(node => node.textContent)).toContain("Risks (7)");
    expect(card.querySelector("li")!.className).toContain("break-words");
  });

  it("drops blank list items so no empty bullet renders", async () => {
    await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done.", risks: ["  ", "", "Real risk."], decisions: ["   "] } }) });
    const card = container.querySelector('section[aria-label="Worker result"]')!;
    expect(card.querySelectorAll("li")).toHaveLength(1);
    expect(card.textContent).toContain("Real risk.");
    expect(card.textContent).not.toContain("Decisions");
  });

  it("shows a failed result's risks and the retry it suggests", async () => {
    await mount({
      session: worker({ status: "completed" }),
      runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "failed", summary: "The guard still fails.", risks: ["Do not adopt this branch."], suggestedNextAction: "retry", suggestedTask: "Fix the guard, then rerun." } }),
    });
    const text = container.querySelector('section[aria-label="Worker result"]')!.textContent ?? "";
    expect(text).toContain("failed");
    expect(text).toContain("Do not adopt this branch.");
    expect(text).toContain("Fix the guard, then rerun.");
  });

  it("shows no result before the worker reports", async () => {
    await mount({ runtime: runtime({ lastResult: { status: "completed", summary: "the previous run" } }) });
    expect(container.querySelector('section[aria-label="Worker result"]')).toBeNull();
    expect(container.textContent).not.toContain("the previous run");
  });

  it("shows no composer at all when the host does not offer steering", async () => {
    await mount({ onSteer: undefined });
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).not.toContain("This worker has finished");
  });

  // Contract: testing/fix-agent-starting-state.md, starting state.
  describe("before the worker's first message", () => {
    beforeEach(() => {
      vi.spyOn(bridgeApi, "sessionForest").mockResolvedValue({ entries: [], head: { activeEntryId: null } } as unknown as SessionForestSnapshot);
    });

    it("draws the reply it waits for as a skeleton named for the worker, not the chat greeting", async () => {
      await mount({
        session: worker({ status: "starting", title: "Rank the gateway repos" }),
        runtime: runtime({ lifecycleState: "starting" }),
      });
      const name = agentName("w1");
      const starting = container.querySelector(`[role="status"][aria-label="${name} is starting"]`);
      expect(starting).not.toBeNull();
      expect(starting!.getAttribute("aria-busy")).toBe("true");
      expect(starting!.textContent).toBe(`${name} is starting`);
      expect(container.querySelector(".animate-spin")).toBeNull();
      expect(container.textContent).not.toContain("Say the word");
    });

    it("says the worker is starting rather than finished", async () => {
      await mount({ session: worker({ status: "starting" }), runtime: runtime({ lifecycleState: "starting" }) });
      expect(container.textContent).not.toContain("This worker has finished");
      expect(container.textContent).toContain("You can steer this worker once it is running");
      expect(container.querySelector('textarea[aria-label="Steer this worker…"]')).toBeNull();
    });

    it("shows the result card, not 'No messages recorded', for a finished worker that reported and recorded no message", async () => {
      await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Footer hints follow the turn state." } }) });
      expect(container.querySelector('section[aria-label="Worker result"]')!.textContent).toContain("Footer hints follow the turn state.");
      expect(container.textContent).not.toContain("No messages recorded");
      expect(container.textContent).not.toContain("is starting");
    });

    it("draws that card in the transcript's column and lets it scroll", async () => {
      await mount({ session: worker({ status: "completed" }), runtime: runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "Done." } }) });
      const column = container.querySelector('section[aria-label="Worker result"]')!.parentElement!;
      expect(column.className).toContain("max-w-conversation");
      expect(column.parentElement!.className).toContain("overflow-y-auto");
    });

    it("shows the starting skeleton and no card while a worker is still active", async () => {
      await mount({ session: worker({ status: "starting" }), runtime: runtime({ lifecycleState: "starting" }) });
      expect(container.querySelector('section[aria-label="Worker result"]')).toBeNull();
      expect(container.querySelector('[role="status"][aria-label$="is starting"]')).not.toBeNull();
    });

    it("notes a worker that ended without a word instead of greeting", async () => {
      await mount({ session: worker({ status: "failed" }), runtime: runtime({ lifecycleState: "failed" }) });
      expect(container.textContent).toContain("No messages recorded");
      expect(container.textContent).not.toContain("is starting");
      expect(container.textContent).toContain("This worker has finished");
    });
  });
});

it("shows a processless child's own messages without offering a steer composer", async () => {
  await mount({session:worker({kind:"harness_subagent"}),runtime:undefined,liveEvents:[live(3,"message.completed",{itemId:"child-reply",role:"assistant",text:"Child-only reply"})]});
  expect(container.textContent).toContain("Child-only reply");
  expect(container.textContent).not.toContain("STATUS UNAVAILABLE");
  expect(container.querySelector("textarea")).toBeNull();
});
