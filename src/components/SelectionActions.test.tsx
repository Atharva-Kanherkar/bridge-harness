// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { REPLY_EXCERPT_LIMIT } from "../replyTo";
import type { Session, SessionEntry } from "../types";

const session: Session = { id: "s", workspaceId: "w", harness: "codex", label: "Chat", status: "idle", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "chat" };
const entry = (id: string, parent: string | null, sequence: number, kind: string, text: string): SessionEntry => ({
  id, sessionId: "s", parentEntryId: parent, sequence, semanticSchemaVersion: 2,
  kind, payload: { text, itemId: `item-${id}` },
  providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
});
const LONG = "z".repeat(REPLY_EXCERPT_LIMIT + 50);
const forestEntries = [
  entry("e-ask", null, 1, "user.message", "Which store should we ship?"),
  entry("e-first", "e-ask", 2, "assistant.message", "Use the event ledger.\n\nIt survives a restart."),
  entry("e-more", "e-first", 3, "user.message", "And the second one?"),
  entry("e-second", "e-more", 4, "assistant.message", LONG),
];

let host: HTMLDivElement;
let outside: HTMLParagraphElement;
let root: Root;
let onCite: ReturnType<typeof vi.fn>;
let onAskAside: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  outside = document.createElement("p");
  outside.textContent = "The side chat's own words";
  document.body.append(host, outside);
  root = createRoot(host);
  onCite = vi.fn();
  onAskAside = vi.fn();
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => root.unmount());
  host.remove();
  outside.remove();
  MotionGlobalConfig.skipAnimations = false;
});

type Props = Partial<React.ComponentProps<typeof AgentConversation>>;
const show = (props: Props = { onCite, onAskAside }) => act(async () => root.render(
  <AgentConversation session={session} forestEntries={forestEntries} activeLeafId="e-second" events={[]} onResolve={() => undefined} {...props} />,
));
const row = (id: string) => host.querySelector<HTMLElement>(`[data-entry-id="${id}"]`)!;
/** The text node that holds `text`. */
function textNode(text: string): Text {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (walker.currentNode.textContent?.includes(text)) return walker.currentNode as Text;
  throw new Error(`no text node holds ${text}`);
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
async function select(start: Node, startAt: number, end: Node, endAt: number) {
  window.getSelection()!.setBaseAndExtent(start, startAt, end, endAt);
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  await settle();
}
async function selectWords(text: string) {
  const node = textNode(text);
  const at = node.data.indexOf(text);
  await select(node, at, node, at + text.length);
}
const bar = () => document.body.querySelector<HTMLElement>("[data-selection-actions]");
const labels = () => [...bar()?.querySelectorAll("button") ?? []].map(button => button.textContent);
const button = (label: string) => [...bar()!.querySelectorAll("button")].find(candidate => candidate.textContent === label)!;
const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const mouse = (type: string, target: EventTarget, button = 0) => act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button })); });

describe("what a selection offers", () => {
  it("shows two labelled buttons, and cites the words with the message that holds them", async () => {
    await show();
    expect(bar()).toBeNull();
    await selectWords("event ledger");
    expect(labels()).toEqual(["Cite text", "Ask in side chat"]);
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls).toEqual([[{ entryId: "e-first", excerpt: "event ledger", cited: true }]]);
    expect(onAskAside).not.toHaveBeenCalled();
    expect(window.getSelection()!.isCollapsed, "the selection is spent").toBe(true);
    expect(bar()).toBeNull();
  });

  it("asks a side chat with the words quoted", async () => {
    await show();
    await selectWords("event ledger");
    await act(async () => button("Ask in side chat").click());
    expect(onAskAside.mock.calls).toEqual([["> event ledger"]]);
    expect(onCite).not.toHaveBeenCalled();
    expect(bar()).toBeNull();
  });

  it("cites the person's own message too", async () => {
    await show();
    await selectWords("store should we ship");
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[0][0]).toMatchObject({ entryId: "e-ask", excerpt: "store should we ship" });
  });

  it("names no message when the words come from two", async () => {
    await show();
    const from = textNode("survives a restart");
    const to = textNode("the second one");
    await select(from, 0, to, to.data.length);
    await act(async () => button("Cite text").click());
    const target = onCite.mock.calls[0][0];
    expect(target.excerpt).toContain("survives a restart");
    expect(target.excerpt).toContain("the second one");
    expect(target).not.toHaveProperty("entryId");
  });

  it("keeps the message when the range only touches the next one, as a triple click does", async () => {
    await show();
    await select(textNode("Use the event"), 0, row("e-more"), 0);
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[0][0].entryId).toBe("e-first");
    // And the other way: a drag that starts at the very end of the one before.
    const before = textNode("store should we ship");
    const last = textNode("Use the event");
    await select(before, before.data.length, last, last.data.length);
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[1][0].entryId).toBe("e-first");
  });

  it("reads past text that cannot be selected, as a WebKit triple click on the last message does", async () => {
    outside.style.userSelect = "none";
    const closed = document.createElement("div");
    closed.style.visibility = "hidden";
    closed.textContent = "A closed popover";
    document.body.append(closed);
    await show();
    await select(textNode("zzz"), 0, document.body, document.body.childNodes.length);
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[0][0].entryId).toBe("e-second");
    closed.remove();
  });

  it("cuts a long selection with an ellipsis line", async () => {
    await show();
    await selectWords(LONG);
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[0][0].excerpt).toBe(`${"z".repeat(REPLY_EXCERPT_LIMIT)}\n…`);
  });
});

describe("when it stays away", () => {
  it("shows only the action that can work", async () => {
    await show({ onAskAside });
    await selectWords("event ledger");
    expect(labels()).toEqual(["Ask in side chat"]);
    await show({ onCite });
    await selectWords("restart");
    expect(labels()).toEqual(["Cite text"]);
    for (const props of [{}, { onCite, onAskAside, readOnly: true }]) {
      await show(props);
      await selectWords("event ledger");
      expect(bar()).toBeNull();
    }
  });

  it("ignores blank and collapsed selections, and words outside the transcript", async () => {
    await show();
    const node = textNode("event ledger");
    const space = node.data.indexOf(" ");
    await select(node, space, node, space + 1);
    expect(bar(), "a space").toBeNull();
    await select(node, 3, node, 3);
    expect(bar(), "a caret").toBeNull();
    await select(outside.firstChild!, 0, outside.firstChild!, 5);
    expect(bar(), "the side chat").toBeNull();
    await select(node, 0, outside.firstChild!, 5);
    expect(bar(), "a drag out of the transcript").toBeNull();
  });

  it("waits for the mouse to come up", async () => {
    await show();
    const node = textNode("event ledger");
    mouse("mousedown", node.parentElement!);
    await selectWords("event ledger");
    expect(bar(), "still dragging").toBeNull();
    mouse("mouseup", node.parentElement!);
    await settle();
    expect(labels()).toHaveLength(2);
  });

  it("goes with another chat", async () => {
    await show();
    await selectWords("event ledger");
    act(() => button("Cite text").focus());
    await show({ onCite, onAskAside, session: { ...session, id: "other" } });
    expect(bar()).toBeNull();
  });
});

describe("leaving it", () => {
  it("goes on Escape, and Escape does nothing else", async () => {
    await show();
    await selectWords("event ledger");
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    expect(press(document.body, "Escape").defaultPrevented).toBe(true);
    expect(bar()).toBeNull();
    expect(onWindow).not.toHaveBeenCalled();
    // With no bar the key is the window's again.
    expect(press(document.body, "Escape").defaultPrevented).toBe(false);
    expect(onWindow).toHaveBeenCalledOnce();
    window.removeEventListener("keydown", onWindow);
  });

  it("goes on a press outside and on the transcript's own scroll, not another pane's", async () => {
    await show();
    await selectWords("event ledger");
    act(() => { outside.dispatchEvent(new Event("scroll")); });
    expect(bar(), "another pane scrolled").not.toBeNull();
    mouse("mousedown", button("Cite text"));
    expect(bar(), "a press on the bar").not.toBeNull();
    act(() => { host.querySelector("[data-conversation-content]")!.parentElement!.dispatchEvent(new Event("scroll")); });
    expect(bar()).toBeNull();
    await selectWords("restart");
    expect(bar()).not.toBeNull();
    mouse("mousedown", outside);
    expect(bar()).toBeNull();
  });
});

describe("from the keyboard", () => {
  it("takes Tab from the selection, and keeps its words once focus is inside", async () => {
    await show();
    await selectWords("event ledger");
    press(document.body, "Tab");
    expect(document.activeElement).toBe(button("Cite text"));
    // The browser drops its selection when a button takes focus.
    window.getSelection()!.removeAllRanges();
    await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
    await settle();
    expect(bar()).not.toBeNull();
    press(document.activeElement!, "Tab");
    expect(document.activeElement).toBe(button("Ask in side chat"));
    press(document.activeElement!, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(button("Cite text"));
    await act(async () => button("Cite text").click());
    expect(onCite.mock.calls[0][0].excerpt).toBe("event ledger");
  });

  it("goes when focus moves on, and never takes Tab from a text field", async () => {
    await show();
    await selectWords("event ledger");
    const field = document.createElement("textarea");
    document.body.append(field);
    act(() => field.focus());
    expect(press(field, "Tab").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field);
    act(() => button("Cite text").focus());
    act(() => field.focus());
    expect(bar()).toBeNull();
    field.remove();
  });
});
