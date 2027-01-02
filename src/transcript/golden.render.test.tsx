// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AgentConversation } from "../components/AgentConversation";
import { normalizeAgentEvent } from "./codec";
import { acpOtherStream, durableEntriesFrom, durableEntries, HARNESSES, harnessStream, type GoldenHarness } from "./golden";
import type { AgentEvent, SessionEntry, Session } from "../types";

/**
 * The last mile: four harnesses, one rendered transcript.
 *
 * `golden.test.ts` proves the reduction agrees. This proves the component above
 * it draws the same thing without knowing which agent produced the turn.
 *
 * **Compared across harnesses, never against a literal.** A fixed expected list
 * would pin today's grouping, and grouping changes; a change that treated
 * every harness identically would then fail here for no reason, and the
 * temptation would be to edit the literal rather than to look. Cross-harness
 * equality is the claim this test actually wants to make, and it survives the
 * rewrite. What the digest does pin is the part that is a contract rather than
 * a layout: that work is folded, and that one row is live while it goes on.
 */

const session = (harness: GoldenHarness): Session => ({
  id: harness, workspaceId: "w", harness, label: "Orchestrator", status: "idle",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: null, restorationMode: "fresh",
  continuationFidelity: "native", kind: "orchestrator",
});

/**
 * Whether a fold is showing its contents.
 *
 * Read off the toggle's own `aria-expanded` rather than off what sits after it.
 * Neighbours are not a reliable answer: a finished group renders a trailer
 * saying how long the work took, and a live collapsed one renders the step it
 * is running right now, both between the button and the disclosure. The
 * attribute is what the button tells a screen reader, so it is the same answer
 * a reader gets.
 */
function opened(toggle: Element): boolean {
  return toggle.getAttribute("aria-expanded") === "true";
}

/**
 * One row, as a reader would describe it: whose it is, what state it is in,
 * whether it is folded. Deliberately not the markup, and deliberately not the
 * prose — provider wording differs and is allowed to.
 */
function rowDigest(row: Element): string {
  const live = row.matches("[data-live-row]") || row.querySelector("[data-live-row]") ? ":live" : "";
  const thought = row.querySelector("[data-thought-run] > button");
  if (thought) return `thought:${opened(thought) ? "open" : "closed"}${live}`;
  const toggle = [...row.querySelectorAll("button")].find(button => /\bsteps?\b/.test(button.textContent ?? ""));
  if (toggle) {
    const steps = /(\d+)\s+steps?/.exec(toggle.textContent ?? "")?.[1] ?? "?";
    return `activity-group:${steps}:${opened(toggle) ? "open" : "closed"}${live}`;
  }
  const turnStatus = row.getAttribute("data-turn-status");
  if (turnStatus) {
    return `turn-status:${turnStatus}${live}`;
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

/**
 * The turn as far as its first thought, before that thought has finished.
 *
 * Cut by normalized type rather than by wire kind: normalization is one event
 * in, one event out, so the index of the first streamed thought in the
 * normalized list is its index in the raw one.
 */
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
    // Not a snapshot of the grouping, which is free to change: the shape of a
    // turn. It opens with what the reader asked for, ends with the answer, and
    // has the work in between, settled and folded.
    const shape = drawn[HARNESSES[0]];
    expect(shape.at(0)).toBe("user-bubble");
    expect(shape.at(-1)).toBe("assistant-prose");
    expect(shape.filter(row => row.startsWith("activity-group:")).length).toBeGreaterThan(0);
    for (const row of shape) expect(row).not.toMatch(/:live$|:open/);
  });

  it("draws one streaming thought mid-turn, whoever is thinking", async () => {
    const drawn: Record<string, string[]> = {};
    for (const harness of HARNESSES) drawn[harness] = await digestOf(harness, { events: untilFirstThought(harness) }, true);

    for (const harness of HARNESSES) {
      expect(drawn[harness], `${harness} draws a thought in flight differently`).toEqual(drawn[HARNESSES[0]]);
      // One live row, and it is the thought's own: the one thing a reader must
      // not be able to use to tell the agents apart.
      expect(drawn[harness].filter(row => row.endsWith(":live"))).toEqual(["thought:closed:live"]);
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
      // A stream cut before its completion frame is still a live turn: the
      // session's own status is not passed on this surface, so `working` is.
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
