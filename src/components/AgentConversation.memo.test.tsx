// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";

const renders = vi.hoisted(() => ({ markdown: 0, mention: 0 }));

vi.mock("./Markdown", async importOriginal => {
  const actual = await importOriginal<typeof import("./Markdown")>();
  return {
    ...actual,
    Markdown: ({ text }: { text: string }) => { renders.markdown += 1; return <div data-markdown="">{text}</div>; },
    MentionText: ({ text }: { text: string }) => { renders.mention += 1; return <span>{text}</span>; },
  };
});

const { AgentConversation } = await import("./AgentConversation");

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

const TURN: AgentEvent[] = [
  event(1, "message.completed", { itemId: "u-1", role: "user", text: "Port the store." }),
  event(2, "reasoning.completed", { itemId: "r-1", text: "Start with the suite." }),
  event(3, "command.started", { itemId: "c-1", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
  event(4, "message.completed", { itemId: "a-1", role: "assistant", text: "Working on it." }),
];

let host: HTMLDivElement;
let root: Root;

function mount(events: AgentEvent[]) {
  act(() => {
    root.render(<AgentConversation session={session} events={events} onResolve={() => {}} />);
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  renders.markdown = 0;
  renders.mention = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
});

describe("a flush that changes one row", () => {
  it("leaves every other row alone", () => {
    mount(TURN);
    expect(renders.markdown).toBeGreaterThan(0);
    const before = { ...renders };

    mount([...TURN, event(0, "command.output_delta", { itemId: "c-1", sequence: 0, status: "inProgress", text: "1 failing\n" })]);
    expect(renders.markdown).toBe(before.markdown);
    expect(renders.mention).toBe(before.mention);
  });

  it("still redraws the row that did change", () => {
    mount(TURN);
    const before = renders.markdown;
    mount([
      ...TURN.slice(0, 3),
      event(4, "message.completed", { itemId: "a-1", role: "assistant", text: "Working on it. Done." }),
    ]);
    expect(renders.markdown).toBeGreaterThan(before);
    expect(host.textContent).toContain("Working on it. Done.");
  });

  it("does not re-render anything at all when the input is unchanged", () => {
    mount(TURN);
    const before = { ...renders };
    mount(TURN);
    expect(renders.markdown).toBe(before.markdown);
    expect(renders.mention).toBe(before.mention);
  });
});

describe("a row's Reply callback", () => {
  it("is not frozen by the row's memo: a new onReply reaches the button", () => {
    const first = vi.fn();
    const second = vi.fn();
    const settled = [...TURN.slice(0, 2), event(4, "message.completed", { itemId: "a-1", role: "assistant", text: "Working on it." })];
    act(() => { root.render(<AgentConversation session={{ ...session, status: "idle" }} events={settled} onResolve={() => {}} onReply={first} />); });
    act(() => { root.render(<AgentConversation session={{ ...session, status: "idle" }} events={settled} onResolve={() => {}} onReply={second} />); });
    const reply = host.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!;
    act(() => reply.click());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
