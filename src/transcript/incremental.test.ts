import { describe, expect, it } from "vitest";
import { appendAgentEventBatch } from "../agentEvents";
import { reduceConversation } from "../conversation";
import type { AgentEvent } from "../types";
import { floodStream } from "./fixtures/codexFlood";
import { acpOtherStream, HARNESSES, harnessStream } from "./golden";
import { createLiveReducer } from "./incremental";
import { asWireKind } from "./wire";

/**
 * The incremental reducer against the full one, after every batch: the rows
 * must be equal whatever the batching, and the fold must actually be kept for
 * the common case (a streamed delta growing, events arriving after it).
 */

/** Feed `stream` through the app's own batching in `size`-event batches, checking every batch. */
function replay(stream: AgentEvent[], size: number) {
  const reducer = createLiveReducer();
  let events: AgentEvent[] = [];
  const kinds = { incremental: 0, full: 0, unchanged: 0 };
  for (let at = 0; at < stream.length; at += size) {
    events = appendAgentEventBatch(events, stream.slice(at, at + size));
    expect(reducer.reduce(events)).toEqual(reduceConversation(events));
    kinds[reducer.last] += 1;
  }
  return kinds;
}

const event = (over: Partial<AgentEvent>): AgentEvent => ({
  id: 0, sequence: 0, sessionId: "s", protocolVersion: 1, kind: asWireKind("message.delta"),
  itemId: null, role: null, status: null, title: null, text: null, data: {}, providerMeta: {}, createdAt: "now",
  ...over,
});

/** A reply streamed in `chunks` deltas between two durable frames, then completed. */
function streamedReply(chunks: number): AgentEvent[] {
  const stream: AgentEvent[] = [event({ id: 1, sequence: 1, kind: asWireKind("message.completed"), itemId: "u", role: "user", status: "completed", text: "go" })];
  for (let i = 0; i < chunks; i += 1) stream.push(event({ itemId: "a", role: "assistant", status: "streaming", text: `word${i} ` }));
  stream.push(event({ id: 2, sequence: 2, kind: asWireKind("message.completed"), itemId: "a", role: "assistant", status: "completed", text: Array.from({ length: chunks }, (_, i) => `word${i} `).join("") }));
  stream.push(event({ kind: asWireKind("turn.completed"), status: "completed", data: { turn: { status: "completed" } } }));
  return stream;
}

describe("the live reducer folds a batch at a time", () => {
  it.each([1, 3, 10, 37])("matches the full reducer on the flood turn in %i-event batches", size => {
    replay(floodStream(60), size);
  });

  it.each(HARNESSES)("matches the full reducer on the %s golden stream, one event at a time", harness => {
    replay(harnessStream(harness), 1);
    replay(harnessStream(harness), 2);
  });

  it("matches the full reducer on the other ACP golden stream", () => {
    replay(acpOtherStream(), 1);
  });

  it("keeps the fold while a reply streams", () => {
    const kinds = replay(streamedReply(40), 1);
    // The first batch folds from nothing; the completion and the turn's end
    // fold on top. Every delta in between grows the one before it.
    expect(kinds.full).toBe(1);
    expect(kinds.incremental).toBe(42);
  });

  it("keeps the fold while the flood streams", () => {
    const kinds = replay(floodStream(100), 10);
    expect(kinds.incremental).toBeGreaterThan(kinds.full * 4);
  });

  it("answers the same window with the same rows", () => {
    const reducer = createLiveReducer();
    const events = appendAgentEventBatch([], floodStream(5));
    const first = reducer.reduce(events);
    expect(reducer.reduce(events)).toBe(first);
    expect(reducer.last).toBe("unchanged");
  });

  it("folds again when the window is trimmed at its head", () => {
    const reducer = createLiveReducer();
    const stream = floodStream(30);
    const events = appendAgentEventBatch([], stream);
    reducer.reduce(events);
    const trimmed = events.slice(5);
    expect(reducer.reduce(trimmed)).toEqual(reduceConversation(trimmed));
    expect(reducer.last).toBe("full");
  });

  it("folds again on a rewind to an earlier window", () => {
    const reducer = createLiveReducer();
    const stream = floodStream(30);
    reducer.reduce(appendAgentEventBatch([], stream));
    const earlier = appendAgentEventBatch([], stream.slice(0, 20));
    expect(reducer.reduce(earlier)).toEqual(reduceConversation(earlier));
    expect(reducer.last).toBe("full");
  });

  it("matches on duplicates, a late tool result and frames out of order", () => {
    const reducer = createLiveReducer();
    const base = harnessStream("codex");
    const check = (events: AgentEvent[]) => expect(reducer.reduce(events)).toEqual(reduceConversation(events));
    let events: AgentEvent[] = [];
    for (const item of base) {
      events = appendAgentEventBatch(events, [item]);
      check(events);
      // The same durable frame again: dropped by the batching, same rows.
      if (item.id > 0) { events = appendAgentEventBatch(events, [item]); check(events); }
    }
    // A tool result for a call that already finished, arriving after the turn.
    const tool = base.find(item => readKind(item).endsWith(".completed") && item.itemId && readKind(item) !== "message.completed");
    if (tool) { events = appendAgentEventBatch(events, [{ ...tool, id: 0, sequence: 0, text: "late output" }]); check(events); }
    // Durable frames that arrive behind ones already folded.
    const shuffled = [...base].reverse();
    const fresh = createLiveReducer();
    let window: AgentEvent[] = [];
    for (const item of shuffled) {
      window = appendAgentEventBatch(window, [item]);
      expect(fresh.reduce(window)).toEqual(reduceConversation(window));
    }
  });

  it("matches when a delta grows behind a turn boundary", () => {
    // A delta merged into one that sits before a completion: folding just the
    // added text after the completion would be wrong, so the fold starts over.
    const reducer = createLiveReducer();
    let events = appendAgentEventBatch([], [
      event({ id: 1, sequence: 1, kind: asWireKind("message.completed"), itemId: "u", role: "user", status: "completed", text: "go" }),
      event({ kind: asWireKind("reasoning.delta"), itemId: "r", status: "streaming", text: "think" }),
      event({ kind: asWireKind("turn.completed"), status: "completed", data: { turn: { status: "completed" } } }),
    ]);
    reducer.reduce(events);
    events = appendAgentEventBatch(events, [event({ kind: asWireKind("reasoning.delta"), itemId: "r", status: "streaming", text: "ing" })]);
    expect(reducer.reduce(events)).toEqual(reduceConversation(events));
  });
});

function readKind(event: AgentEvent): string {
  return String(event.kind);
}
