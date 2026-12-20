// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AgentConversation } from "../components/AgentConversation";
import { normalizeAgentEvent } from "./codec";
import { acpOtherStream, durableEntriesFrom, durableEntries, HARNESSES, harnessStream, type GoldenHarness } from "./golden";
import type { AgentEvent, SessionEntry, Session } from "../types";

const session = (harness: GoldenHarness): Session => ({
  id: harness, workspaceId: "w", harness, label: "Orchestrator", status: "idle",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: null, restorationMode: "fresh",
  continuationFidelity: "native", kind: "orchestrator",
});

function opened(toggle: Element): boolean {
  return toggle.getAttribute("aria-expanded") === "true";
}

function rowDigest(row: Element): string {
  const toggle = [...row.querySelectorAll("button")].find(button => /\bsteps?\b/.test(button.textContent ?? ""));
  if (toggle) {
    const steps = /(\d+)\s+steps?/.exec(toggle.textContent ?? "")?.[1] ?? "?";
    return `activity-group:${steps}:${opened(toggle) ? "open" : "closed"}`;
  }
  const turnStatus = row.getAttribute("data-turn-status");
  if (turnStatus) {
    return `turn-status:${turnStatus}:${row.querySelector("[data-thinking-row]") ? "mark" : "no-mark"}`;
  }
  const thought = row.querySelector("[data-thinking]");
  if (thought) {
    const state = thought.getAttribute("data-thinking");
    if (state === "streaming") {
      return `thought:streaming:${(thought as HTMLDetailsElement).open ? "open" : "closed"}`;
    }
    return `thought:completed:${(thought as HTMLDetailsElement).open ? "open" : "closed"}`;
  }
  if (row.querySelector('[class*="max-w-[85%]"]')) return "user-bubble";
  if (row.querySelector("[data-thinking-row]")) return "assistant-prose:pending";
  return "assistant-prose";
}

async function render(
  harness: GoldenHarness,
  source: { events?: AgentEvent[]; forestEntries?: SessionEntry[] },
  working = false,
): Promise<{ container: HTMLDivElement; digest: string[]; unmount: () => Promise<void> }> {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <AgentConversation
      session={session(harness)}
      onResolve={() => undefined}
      events={source.events ?? []}
      forestEntries={source.forestEntries}
      activeLeafId={source.forestEntries?.at(-1)?.id ?? null}
      working={working}
    />,
  ));
  const rows = container.querySelector("[data-conversation-content]");
  return {
    container,
    digest: [...(rows?.children ?? [])].map(rowDigest),
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

async function digestOf(harness: GoldenHarness, source: { events?: AgentEvent[]; forestEntries?: SessionEntry[] }, working = false): Promise<string[]> {
  const { digest, unmount } = await render(harness, source, working);
  await unmount();
  return digest;
}

function untilFirstThought(harness: GoldenHarness): AgentEvent[] {
  const events = harnessStream(harness);
  const firstThought = events.map(normalizeAgentEvent).findIndex(event => event.type === "thinking.delta");
  expect(firstThought, `${harness} streams no thought at all`).toBeGreaterThanOrEqual(0);
  return events.slice(0, firstThought + 1);
}

describe("golden streams, rendered", () => {
  it("draws the same transcript for every harness", async () => {
    const drawn: Record<string, string[]> = {};
    for (const harness of HARNESSES) drawn[harness] = await digestOf(harness, { events: harnessStream(harness) });

    for (const harness of HARNESSES) {
      expect(drawn[harness], `${harness} drew a different transcript`).toEqual(drawn[HARNESSES[0]]);
    }
    const shape = drawn[HARNESSES[0]];
    expect(shape.at(0)).toBe("user-bubble");
    expect(shape.at(-1)).toBe("assistant-prose");
    expect(shape.filter(row => row.startsWith("thought:")).length).toBeGreaterThan(0);
    expect(shape.filter(row => row.startsWith("activity-group:")).length).toBeGreaterThan(0);
    for (const row of shape) {
      if (row.startsWith("thought:")) expect(row).toBe("thought:completed:closed");
    }
  });

  it("draws one streaming thought mid-turn, whoever is thinking", async () => {
    const drawn: Record<string, string[]> = {};
    for (const harness of HARNESSES) drawn[harness] = await digestOf(harness, { events: untilFirstThought(harness) }, true);

    for (const harness of HARNESSES) {
      expect(drawn[harness], `${harness} draws a thought in flight differently`).toEqual(drawn[HARNESSES[0]]);
      expect(drawn[harness]).toContain("thought:streaming:closed");
      expect(drawn[harness]).toContain("turn-status:streaming_thought:mark");
    }
  });

  it("draws the durable projection the way it drew the live one", async () => {
    for (const harness of HARNESSES) {
      const live = await digestOf(harness, { events: harnessStream(harness) });
      const durable = await digestOf(harness, { forestEntries: durableEntries(harness) });
      expect(durable, `${harness} replays as a different transcript than it streamed`).toEqual(live);
    }
  });
});

it("renders a distinct finished cue for an ACP action, including replay", async () => {
  const frames = acpOtherStream();
  for (const completed of [false, true]) {
    const events = completed ? frames : frames.slice(0, 2);
    for (const source of [{ events }, { forestEntries: durableEntriesFrom("cursor", events) }]) {
      const view = await render("cursor", source, !completed);
      try {
        for (const button of view.container.querySelectorAll('button[aria-expanded="false"]')) {
          if (/steps?/.test(button.textContent ?? "")) await act(async () => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
        }
        expect(view.container.textContent).toContain(`${completed ? "Finished" : "Running"}: Resolve project context`);
        expect(view.container.textContent).not.toContain(`${completed ? "Running" : "Finished"}: Resolve project context`);
      } finally { await view.unmount(); }
    }
  }
});
