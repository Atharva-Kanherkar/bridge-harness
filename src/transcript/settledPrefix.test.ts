import { describe, expect, it } from "vitest";
import { appendAgentEventBatch } from "../agentEvents";
import { alignTurns, foldHarnessSubagents, foldWorkerDelegations, groupItems, mergeConversationProjections, projectSessionConversation, type ConversationItem } from "../conversation";
import { foldRepeatedFailures } from "../providerFailure";
import type { AgentEvent, SessionEntry } from "../types";
import { floodStream } from "./fixtures/codexFlood";
import { HARNESSES, harnessStream } from "./golden";
import { createGrouper } from "./grouping";
import { createLiveReducer } from "./incremental";

/**
 * The settled history a streaming batch no longer pays for: the merge reads the
 * stored rows once per stored list, and grouping keeps the rows of turns that
 * did not change. Both must give exactly what the whole computation gives.
 */

function history(size: number): SessionEntry[] {
  return Array.from({ length: size }, (_, i) => ({
    id: `e${i}`, sessionId: "flood", parentEntryId: i ? `e${i - 1}` : null, sequence: i + 1,
    semanticSchemaVersion: 2, kind: i % 2 ? "assistant.message" : "user.message",
    payload: { itemId: `h${i}`, text: `history message ${i}`, role: i % 2 ? "assistant" : "user", status: "completed" },
    providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
  }));
}

function turnAfter(after: number, steps: number): AgentEvent[] {
  return floodStream(steps).map(event => event.sequence > 0 ? { ...event, id: event.id + after, sequence: event.sequence + after } : event);
}

const fold = (items: ConversationItem[]) => alignTurns(foldWorkerDelegations(foldRepeatedFailures(foldHarnessSubagents(items)).filter(item => item.type !== "raw")));

describe("merge over a kept stored list", () => {
  it("equals the merge over a fresh copy, batch after batch", () => {
    const durable = projectSessionConversation(history(200), "e199");
    const reducer = createLiveReducer();
    const turn = turnAfter(200, 40);
    let events: AgentEvent[] = [];
    for (let at = 0; at < turn.length; at += 7) {
      events = appendAgentEventBatch(events, turn.slice(at, at + 7));
      const live = reducer.reduce(events);
      expect(mergeConversationProjections(durable, live)).toEqual(mergeConversationProjections([...durable], live));
    }
  });

  it("rereads the stored rows when a live prompt moves the turn boundaries", () => {
    const durable = projectSessionConversation(history(10), "e9");
    const before = mergeConversationProjections(durable, []);
    const prompt = { ...durable[0], identity: "live-u", key: "live-u", itemId: "live-u", entryId: undefined, sequence: 50, text: "again" };
    const reply = { ...durable[1], identity: "live-a", key: "live-a", itemId: "h1", entryId: undefined, sequence: 51 };
    expect(mergeConversationProjections(durable, [prompt, reply])).toEqual(mergeConversationProjections([...durable], [prompt, reply]));
    expect(mergeConversationProjections(durable, [])).toEqual(before);
  });

  it("each golden harness matches with its stream split in two", () => {
    for (const harness of HARNESSES) {
      const stream = harnessStream(harness);
      const half = Math.floor(stream.length / 2);
      const durable = createLiveReducer().reduce(stream.slice(0, half));
      const reducer = createLiveReducer();
      let events: AgentEvent[] = [];
      for (const event of stream) {
        events = appendAgentEventBatch(events, [event]);
        const live = reducer.reduce(events);
        expect(mergeConversationProjections(durable, live), harness).toEqual(mergeConversationProjections([...durable], live));
      }
    }
  });
});

describe("grouping a growing list", () => {
  it("equals groupItems after every batch, history and all", () => {
    for (const size of [0, 300]) {
      const durable = size ? projectSessionConversation(history(size), `e${size - 1}`) : [];
      const reducer = createLiveReducer();
      const grouper = createGrouper();
      const turn = turnAfter(size, 60);
      let events: AgentEvent[] = [];
      for (let at = 0; at < turn.length; at += 10) {
        events = appendAgentEventBatch(events, turn.slice(at, at + 10));
        const items = fold(mergeConversationProjections(durable, reducer.reduce(events)));
        expect(grouper.group(items)).toEqual(groupItems(items));
      }
    }
  });

  it("each golden harness matches one event at a time", () => {
    for (const harness of HARNESSES) {
      const reducer = createLiveReducer();
      const grouper = createGrouper();
      let events: AgentEvent[] = [];
      for (const event of harnessStream(harness)) {
        events = appendAgentEventBatch(events, [event]);
        const items = alignTurns(reducer.reduce(events));
        expect(grouper.group(items), harness).toEqual(groupItems(items));
      }
    }
  });

  it("keeps the settled turns' rows as the same objects", () => {
    const durable = projectSessionConversation(history(100), "e99");
    const reducer = createLiveReducer();
    const grouper = createGrouper();
    const turn = turnAfter(100, 20);
    const first = grouper.group(fold(mergeConversationProjections(durable, reducer.reduce(turn.slice(0, 10)))));
    const second = grouper.group(fold(mergeConversationProjections(durable, reducer.reduce(turn.slice(0, 30)))));
    // History is 50 turns of a prompt and a reply, one row each; the last of
    // them is the turn still streaming, walked again.
    for (let i = 0; i < 98; i += 1) expect(second[i]).toBe(first[i]);
  });

  it("matches when the list shrinks, changes mid-way, or a seam row changes turn", () => {
    const durable = projectSessionConversation(history(40), "e39");
    const items = fold(mergeConversationProjections(durable, createLiveReducer().reduce(turnAfter(40, 20))));
    const grouper = createGrouper();
    const check = (list: ConversationItem[]) => expect(grouper.group(list)).toEqual(groupItems(list));
    check(items);
    check(items.slice(0, 25));
    check(items);
    const changed = [...items];
    changed[10] = { ...changed[10], text: "changed" };
    check(changed);
    // Row 2 opens turn 2; folded back into turn 1, the seam before it is gone.
    const merged = [...items];
    merged[2] = { ...merged[2], type: "message", role: "assistant", turn: 1 };
    merged[3] = { ...merged[3], turn: 1 };
    check(merged);
    check(items);
    check([]);
    check(items);
  });

  it("matches with raw provider rows, whose group trails the output", () => {
    const items = fold(mergeConversationProjections(projectSessionConversation(history(20), "e19"), []));
    const raw = { ...items[5], type: "raw" as const, identity: "raw-1", key: "raw-1" };
    const grouper = createGrouper();
    const withRaw = [...items.slice(0, 6), raw, ...items.slice(6)];
    expect(grouper.group(items)).toEqual(groupItems(items));
    expect(grouper.group(withRaw)).toEqual(groupItems(withRaw));
    expect(grouper.group([...withRaw, items[19]])).toEqual(groupItems([...withRaw, items[19]]));
    expect(grouper.group(items)).toEqual(groupItems(items));
  });
});

describe("worker delegation fold", () => {
  const spawn = (child: string, at: number): ConversationItem => ({
    type: "delegation", key: `spawn-${child}`, identity: `spawn-${child}`, sequence: at, turn: 1, text: "objective",
    status: "running", data: { childSessionId: child },
  } as unknown as ConversationItem);

  it("passes a spawn no result reaches through as the same object", () => {
    const items = [spawn("a", 1), spawn("b", 2)];
    const folded = foldWorkerDelegations(items);
    expect(folded[0]).toBe(items[0]);
    expect(folded[1]).toBe(items[1]);
  });

  it("copies a spawn before folding its result in, leaving the input alone", () => {
    const items = [spawn("a", 1), { ...spawn("a", 2), key: "result", status: "completed", data: { childSessionId: "a", delivered: true } } as ConversationItem];
    const folded = foldWorkerDelegations(items);
    expect(folded).toHaveLength(1);
    expect(folded[0]).not.toBe(items[0]);
    expect(folded[0].data.delivered).toBe(true);
    expect(items[0].data.delivered).toBeUndefined();
    expect(items[0].status).toBe("running");
  });
});
