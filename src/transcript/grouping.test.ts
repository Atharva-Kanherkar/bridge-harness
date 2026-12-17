import { describe, expect, it } from "vitest";
import { mergeConversationProjections, projectSessionConversation, reduceConversation } from "../conversation";
import { durableEntriesFrom, HARNESSES, harnessStream } from "./golden";
import { alignTurns, groupItems } from "./grouping";
import type { ConversationItem, ConversationItemType } from "./item";

/**
 * The folding rules, as data.
 *
 * One turn's tool work is one group. A thought inside the run travels with it;
 * a thought outside it stands alone; anything a reader has to read or answer
 * closes the run and keeps its place.
 */

let sequence = 0;
const item = (type: ConversationItemType, overrides: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return {
    key: `k${sequence}`, identity: `i${sequence}`, type, eventId: sequence, sequence,
    turn: 1, text: "", data: {}, ...overrides,
  };
};

const shape = (items: ConversationItem[]) =>
  groupItems(items).map(entry => entry.kind === "item" ? entry.item.type : entry.kind);

describe("groupItems", () => {
  it("folds a run of tool calls into one group however many thoughts interrupt it", () => {
    const items = [];
    for (let step = 0; step < 40; step += 1) {
      items.push(item("reasoning", { text: `thinking ${step}` }));
      items.push(item("activity"));
    }
    const rendered = groupItems(items);
    // The first thought came before any call, so it stands alone. Every other
    // thought fell inside the run and travelled with it.
    expect(shape(items)).toEqual(["reasoning", "group"]);
    const group = rendered[1];
    expect(group.kind === "group" && group.items).toHaveLength(79);
  });

  it("keeps a thought after the last call at the top level", () => {
    expect(shape([
      item("activity"),
      item("reasoning", { text: "done, writing it up" }),
      item("message", { role: "assistant", text: "here is what I did" }),
    ])).toEqual(["group", "reasoning", "message"]);
  });

  it("keeps a command the person ran out of the agent's run", () => {
    const person = item("activity", { data: { type: "commandExecution", command: "git status", origin: "person" } });
    const rendered = groupItems([item("activity"), person, item("activity")]);
    expect(rendered.map(entry => entry.kind)).toEqual(["group", "item", "group"]);
    expect(rendered[1].kind === "item" && rendered[1].item).toBe(person);
  });

  it("does not let a plan update split a run", () => {
    expect(shape([
      item("activity"),
      item("plan", { title: "Next step" }),
      item("activity"),
    ])).toEqual(["group"]);
  });

  it("lets prose close a run, because narrative order is the point", () => {
    expect(shape([
      item("activity"),
      item("message", { role: "assistant", text: "found it" }),
      item("activity"),
    ])).toEqual(["group", "message", "group"]);
  });

  it("lets a decision the reader has to make stand on its own", () => {
    expect(shape([
      item("activity"),
      item("permission", { status: "pending" }),
      item("activity"),
    ])).toEqual(["group", "permission", "group"]);
  });

  it("lets a permission Bridge granted on its own neither draw nor split the run", () => {
    // An ACP agent asks before nearly every call; auto-approve answers each.
    const items = [];
    for (let step = 0; step < 5; step += 1) {
      items.push(item("activity"));
      items.push(item("permission", { status: "settling", data: { resolvedBy: "policy" } }));
      items.push(item("permission", { status: "allowed_for_session", data: { resolvedBy: "policy" } }));
      items.push(item("permission", { status: "allowed_once", data: { resolvedBy: "workflow" } }));
    }
    const rendered = groupItems(items);
    expect(shape(items)).toEqual(["group"]);
    const group = rendered[0];
    expect(group.kind === "group" && group.items.map(row => row.type)).toEqual(Array(5).fill("activity"));
  });

  it.each([
    ["an open ask", { status: "pending" }],
    ["a person's answer", { status: "allowed_once", data: { resolvedBy: "human" } }],
    ["an answer with no actor", { status: "allowed_for_session" }],
    ["a refusal by policy", { status: "declined", data: { resolvedBy: "policy" } }],
    ["a policy answer that never reached the agent", { status: "failed", data: { resolvedBy: "policy" } }],
  ] as const)("still stands alone for %s", (_label, overrides) => {
    expect(shape([
      item("activity"),
      item("permission", { data: {}, ...overrides }),
      item("activity"),
    ])).toEqual(["group", "permission", "group"]);
  });

  it("draws any mix of asks exactly as if the standing grants were never there", () => {
    // Seeded, so a failure replays: every actor and state the backend writes,
    // across turns, with prose, thoughts and work in between.
    let seed = 0x5eed;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const actors = ["policy", "workflow", "human", undefined];
    const states = ["pending", "settling", "allowed_once", "allowed_for_session", "declined", "failed", "cancelled"];
    for (let run = 0; run < 400; run += 1) {
      const items: ConversationItem[] = [];
      let turn = 1;
      for (let step = 0; step < 12; step += 1) {
        if (random(6) === 0) turn += 1;
        const pick = random(5);
        if (pick === 0) {
          const actor = actors[random(actors.length)];
          items.push(item("permission", { turn, status: states[random(states.length)], data: actor ? { resolvedBy: actor } : {} }));
        } else {
          items.push(item((["activity", "activity", "reasoning", "message"] as const)[pick - 1], { turn }));
        }
      }
      const standing = (row: ConversationItem) => row.type === "permission"
        && (row.data.resolvedBy === "policy" || row.data.resolvedBy === "workflow")
        && ["settling", "allowed_once", "allowed_for_session"].includes(row.status ?? "");
      const rendered = groupItems(items);
      expect(rendered, `run ${run}`).toEqual(groupItems(items.filter(row => !standing(row))));
      const shown = rendered.flatMap(row => row.kind === "item" ? [row.item] : row.items);
      expect(shown.filter(row => row.type === "permission"), `run ${run}`)
        .toEqual(items.filter(row => row.type === "permission" && !standing(row)));
    }
  });

  it("leaves Bridge's own approvals alone, whoever settled them", () => {
    // A delegation scope approval is a different surface with its own rules.
    expect(shape([
      item("activity"),
      item("approval", { status: "allowed_for_session", data: { resolvedBy: "policy" } }),
      item("activity"),
    ])).toEqual(["group", "approval", "group"]);
  });

  it("never merges work from two turns", () => {
    expect(shape([
      item("activity", { turn: 1 }),
      item("reasoning", { turn: 2, text: "new instructions" }),
      item("activity", { turn: 2 }),
    ])).toEqual(["group", "reasoning", "group"]);
  });

  it("keeps the group's key on the identity of the call that opened it", () => {
    const first = item("activity", { key: "live-key", identity: "cmd-1" });
    const [group] = groupItems([first, item("activity")]);
    expect(group.kind === "group" && group.key).toBe("group:cmd-1");
  });

  it("coalesces consecutive top-level thoughts into one row", () => {
    const rendered = groupItems([
      item("reasoning", { text: "first" }),
      item("reasoning", { text: "second" }),
    ]);
    expect(rendered).toHaveLength(1);
    expect(rendered[0].kind === "item" && rendered[0].item.text).toBe("first\nsecond");
  });

  it("does not write through the items it was given", () => {
    const first = item("reasoning", { text: "first" });
    groupItems([first, item("reasoning", { text: "second" })]);
    expect(first.text).toBe("first");
  });

  it("collects raw provider events into one inspector at the end", () => {
    expect(shape([
      item("raw"),
      item("activity"),
      item("raw"),
    ])).toEqual(["group", "raw-group"]);
  });

  it("keeps a model change out of the run it interrupts", () => {
    expect(shape([
      item("activity"),
      item("model-change"),
      item("activity"),
    ])).toEqual(["group", "model-change", "group"]);
  });

  it("keeps a resumed model change out of the run just the same", () => {
    // The milestone is a normalized item type, so grouping finds it however
    // the switch went — natively resumed or freshly started.
    expect(shape([
      item("activity"),
      item("model-change", { data: { modelChanged: true, freshProviderSession: false } }),
      item("activity"),
    ])).toEqual(["group", "model-change", "group"]);
  });
});

describe("row keys", () => {
  it("falls back to a unique key when two rows share an identity", () => {
    const first = item("message", { role: "assistant", identity: "same" });
    const second = item("message", { role: "assistant", identity: "same" });
    const keys = groupItems([first, second]).map(entry => entry.key);
    expect(keys[0]).toBe("row:same");
    expect(new Set(keys).size).toBe(2);
  });

  it.each(HARNESSES)("keys each %s reply by its cross-projection identity at every forest lag", harness => {
    const stream = harnessStream(harness);
    const sessionId = stream[0].sessionId;
    const durable = stream.filter(event => event.sequence > 0);
    const replyKeys = (cut: number) => {
      const entries = durableEntriesFrom(sessionId, durable.slice(0, cut));
      const durableItems = entries.length ? projectSessionConversation(entries, entries[entries.length - 1].id) : [];
      const items = alignTurns(mergeConversationProjections(durableItems, reduceConversation(stream)).filter(row => row.type !== "raw"));
      return groupItems(items).flatMap(entry => entry.kind === "item" && entry.item.type === "message" && entry.item.role !== "user" ? [entry.key] : []);
    };
    const live = replyKeys(0);
    expect(live).toHaveLength(1);
    for (let cut = 1; cut <= durable.length; cut += 1) expect(replyKeys(cut)).toEqual(live);
  });
});
