import { describe, expect, it } from "vitest";
import { groupItems } from "./grouping";
import type { ConversationItem, ConversationItemType } from "./item";
import { endsOnUnfinishedCard, failedRuns, joinRuns, lastRunMark, liveRunKey, replyMark, type LiveRunOptions } from "./liveRun";

// Contract: testing/feat-single-live-row.md.

let sequence = 0;
const item = (type: ConversationItemType, name: string, overrides: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return { key: name, identity: name, type, eventId: sequence, sequence, turn: 1, text: "", data: {}, ...overrides };
};
const thought = (name: string, overrides: Partial<ConversationItem> = {}) => item("reasoning", name, { text: name, status: "completed", ...overrides });
const call = (name: string, overrides: Partial<ConversationItem> = {}) => item("activity", name, { title: name, status: "completed", ...overrides });
const says = (text: string, overrides: Partial<ConversationItem> = {}) => item("message", `says:${text}`, { role: "assistant", text, ...overrides });
const asks = (turn = 1) => item("message", `asks:${turn}`, { role: "user", text: "go", turn });
const plan = (name: string) => item("plan", name);

const rows = (items: ConversationItem[], showThinking = true) => joinRuns(groupItems(items), showThinking);
const shape = (items: ConversationItem[], showThinking = true) => rows(items, showThinking)
  .map(entry => entry.kind === "item" ? entry.item.type : `(${entry.items.map(row => row.key).join(" ")})`);

describe("joinRuns", () => {
  it("makes one row of the thoughts before, between and after a run's calls", () => {
    expect(shape([asks(), thought("a"), call("b"), thought("c"), call("d"), thought("e"), says("done")]))
      .toEqual(["message", "(a b c d e)", "message"]);
  });

  it("makes a run of a thought on its own", () => {
    expect(shape([thought("a"), says("done")])).toEqual(["(a)", "message"]);
  });

  it("keeps a run's key from its first thought through every step that joins", () => {
    const steps = [thought("a"), call("b"), thought("c"), call("d")];
    const keys = steps.map((_, index) => rows(steps.slice(0, index + 1)).map(entry => entry.key));
    expect(new Set(keys.flat()).size).toBe(1);
  });

  it("lets prose, a question and an error end a run", () => {
    for (const between of [says("found it"), item("question", "q"), item("error", "e")]) {
      expect(shape([thought("a"), between, thought("b"), call("c")])).toEqual(["(a)", between.type, "(b c)"]);
    }
  });

  it("lets a plan end a run that has only thought, and stand under one that has worked", () => {
    expect(shape([thought("a"), plan("p"), thought("b"), call("c")])).toEqual(["(a)", "plan", "(b c)"]);
    expect(shape([call("a"), plan("p"), thought("b")])).toEqual(["(a b)", "plan"]);
    expect(shape([call("a"), plan("p"), thought("b"), call("c")])).toEqual(["(a p b c)"]);
  });

  it("never joins work from two turns", () => {
    expect(shape([call("a"), thought("b", { turn: 2 }), call("c", { turn: 2 })])).toEqual(["(a)", "(b c)"]);
    expect(shape([thought("a"), call("b", { turn: 2 })])).toEqual(["(a)", "(b)"]);
  });

  it("drops thoughts whole when thinking is hidden", () => {
    expect(shape([thought("a"), call("b"), thought("c"), call("d"), thought("e")], false)).toEqual(["(b d)"]);
    expect(shape([thought("a"), says("done")], false)).toEqual(["message"]);
  });

  it("does not write through the rows it was given", () => {
    const grouped = groupItems([call("a"), thought("b"), plan("p"), call("c"), thought("d")]);
    const before = JSON.stringify(grouped);
    joinRuns(grouped, true);
    joinRuns(grouped, false);
    expect(JSON.stringify(grouped)).toBe(before);
  });

  it("hands back untouched rows as they were", () => {
    const grouped = groupItems([asks(), call("a"), says("done")]);
    expect(joinRuns(grouped, true).every((entry, index) => entry === grouped[index])).toBe(true);
  });

  it("loses and repeats nothing, and keys every row apart, whatever the order", () => {
    let seed = 0x1234;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let run = 0; run < 400; run += 1) {
      let turn = 1;
      const items = Array.from({ length: 14 }, (_, step) => {
        if (random(6) === 0) turn += 1;
        const type = (["reasoning", "reasoning", "activity", "activity", "plan", "message"] as const)[random(6)];
        return item(type, `${run}-${step}`, { turn, text: `${step}` });
      });
      const grouped = groupItems(items);
      const joined = joinRuns(grouped, true);
      const names = (entries: typeof joined) => entries.flatMap(entry => entry.kind === "item" ? [entry.item.key] : entry.items.map(row => row.key));
      expect(names(joined).sort(), `run ${run}`).toEqual(names(grouped).sort());
      expect(new Set(joined.map(entry => entry.key)).size, `run ${run}`).toBe(joined.length);
      for (const entry of joined) {
        if (entry.kind === "item") expect(entry.item.type).not.toBe("reasoning");
        else expect(new Set(entry.items.map(row => row.turn)).size, `run ${run}`).toBe(1);
      }
    }
  });
});

describe("liveRunKey", () => {
  const options: LiveRunOptions = { turn: 1, working: true, runtimeActive: true };
  const live = (items: ConversationItem[], overrides: Partial<LiveRunOptions> = {}) => liveRunKey(rows(items), { ...options, ...overrides });
  const key = (items: ConversationItem[], index: number) => rows(items)[index].key;
  const running = (name: string, data: Record<string, unknown> = {}) => call(name, { status: "inProgress", data });

  it("is the run at the foot of the turn, running or between steps", () => {
    const items = [asks(), thought("a"), call("b")];
    expect(live(items)).toBe(key(items, 1));
    expect(live(items, { working: false })).toBeUndefined();
  });

  it("is nothing once words, a card or an error end the run", () => {
    for (const end of [says("so"), item("permission", "p", { status: "pending" }), item("error", "e"), item("delegation", "d")]) {
      expect(live([call("a"), end])).toBeUndefined();
    }
  });

  it("sees past a plan under the run and a reply with no words yet", () => {
    const items = [call("a"), plan("p"), says("", { status: "streaming" })];
    expect(live(items)).toBe(key(items, 0));
  });

  it("stays with a call still running above the agent's words, but not with background work", () => {
    const items = [running("a"), says("meanwhile")];
    expect(live(items)).toBe(key(items, 0));
    expect(live([running("a", { background: true }), says("meanwhile")])).toBeUndefined();
    expect(live(items, { runtimeActive: false })).toBeUndefined();
  });

  it("never reaches into an earlier turn", () => {
    expect(live([call("a"), asks(2)], { turn: 2 })).toBeUndefined();
  });

  it("leaves a run that settled before this turn's work alone until it grows", () => {
    const items = [call("a")];
    const settledRun = lastRunMark(rows(items));
    expect(live(items, { settledRun })).toBeUndefined();
    const more = [...items, call("b")];
    expect(live(more, { settledRun })).toBe(key(more, 0));
  });
});

describe("the foot of the turn", () => {
  it("moves its mark as words arrive, and has none without them", () => {
    const mark = (text: string) => replyMark(rows([asks(), says(text, { key: "m", identity: "m" })]), 1);
    expect(mark("He")).not.toBe(mark("Hello"));
    expect(mark(" ")).toBeUndefined();
    expect(replyMark(rows([asks()]), 1)).toBeUndefined();
    expect(replyMark(rows([says("old")]), 2)).toBeUndefined();
  });

  it("knows a visual still being written from a finished one", () => {
    const visual = (status: string) => rows([call("v", { status, data: { type: "mcpToolCall", server: "bridge", tool: "html_render", arguments: {} } })]);
    expect(endsOnUnfinishedCard(visual("inProgress"), 1)).toBe(true);
    expect(endsOnUnfinishedCard(visual("completed"), 1)).toBe(false);
  });

  it("calls a run failed only when its turn ended on an error under it", () => {
    const failed = (items: ConversationItem[]) => failedRuns(rows(items)).size;
    expect(failed([call("a"), item("error", "e", { status: "failed" })])).toBe(1);
    expect(failed([call("a"), item("error", "e", { status: "retrying" })])).toBe(0);
    expect(failed([call("a"), says("moving on"), item("error", "e", { status: "failed" })])).toBe(0);
  });
});
