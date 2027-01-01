import { describe, expect, it } from "vitest";
import type { ConversationItem } from "./item";
import { approvalAsks } from "./waitingApprovals";

const SHARE = "achg_0123456789abcdef0123456789abcdef";
const ORG = "ochg_0123456789abcdef0123456789abcdef";
const item = (key: string, overrides: Partial<ConversationItem> = {}): ConversationItem =>
  ({ key, identity: key, type: "message", title: "", text: "", status: "completed", data: {}, turn: 1, sequence: 1, eventId: 1, ...overrides }) as unknown as ConversationItem;
const tool = (key: string, name: string, approvalId: string, turn = 1) =>
  item(key, { type: "activity", turn, data: { type: "tool_use", name, content: JSON.stringify({ status: "needs_approval", approvalId }) } });
const keys = (asks: ReturnType<typeof approvalAsks>) => asks.map(ask => `${ask.kind}:${ask.item.key}`);

describe("approvalAsks", () => {
  it("finds every kind of request in order, however much was written after it", () => {
    const items = [
      tool("share", "mcp__bridge__notes_publish", SHARE),
      item("reply"),
      tool("org", "mcp__bridge-org__team_create", ORG),
      item("permission", { type: "permission", status: "pending" }),
      item("write", { type: "approval", status: "pending" }),
      ...Array.from({ length: 200 }, (_, index) => item(`later-${index}`)),
    ];
    expect(keys(approvalAsks(items, { latestTurn: 1, blocked: false })))
      .toEqual(["sharing:share", "organization:org", "decision:permission", "decision:write"]);
  });

  it("keeps a permission that is still settling and drops the answered ones", () => {
    const items = [
      item("settling", { type: "permission", status: "settling" }),
      item("accepted", { type: "permission", status: "accept" }),
      item("failed", { type: "permission", status: "failed" }),
      item("declined", { type: "approval", status: "decline" }),
      item("question", { type: "question", status: "pending" }),
    ];
    expect(keys(approvalAsks(items, { latestTurn: 1, blocked: false }))).toEqual(["decision:settling"]);
  });

  it("never lists a permission a setting or a workflow answers by itself", () => {
    const items = ["policy", "workflow"].map(resolvedBy => item(resolvedBy, { type: "permission", status: "settling", data: { resolvedBy } }));
    expect(approvalAsks(items, { latestTurn: 1, blocked: false })).toEqual([]);
    expect(approvalAsks(items, { latestTurn: 1, blocked: true })).toEqual([]);
  });

  it("leaves a request an earlier turn abandoned in the chat, unless the agent is blocked now", () => {
    const items = [item("old", { type: "permission", status: "pending", turn: 1 }), item("prompt", { turn: 2 })];
    expect(approvalAsks(items, { latestTurn: 2, blocked: false })).toEqual([]);
    expect(keys(approvalAsks(items, { latestTurn: 2, blocked: true }))).toEqual(["decision:old"]);
  });

  it("lists only the newest asking turn while the agent is blocked, never the ones older turns left open", () => {
    const items = [
      item("dead", { type: "permission", status: "pending", turn: 1 }),
      item("dead-write", { type: "approval", status: "pending", turn: 2 }),
      item("live", { type: "permission", status: "pending", turn: 3 }),
      item("live-too", { type: "permission", status: "pending", turn: 3 }),
    ];
    expect(keys(approvalAsks(items, { latestTurn: 3, blocked: true }))).toEqual(["decision:live", "decision:live-too"]);
    expect(keys(approvalAsks([...items, item("steer", { turn: 4 })], { latestTurn: 4, blocked: true }))).toEqual(["decision:live", "decision:live-too"]);
  });

  it("lists no older decision while a question is what blocks the agent", () => {
    const question = item("question", { type: "question", status: "pending", turn: 3 });
    const old = item("old", { type: "permission", status: "pending", turn: 1 });
    const beside = item("beside", { type: "permission", status: "pending", turn: 3 });
    expect(approvalAsks([old, question], { latestTurn: 3, blocked: true })).toEqual([]);
    expect(keys(approvalAsks([old, question, beside], { latestTurn: 3, blocked: true }))).toEqual(["decision:beside"]);
  });

  it("lists a sharing request from an earlier turn, and the same request once", () => {
    const items = [tool("first", "mcp__bridge__notes_share", SHARE), tool("again", "mcp__bridge__notes_share", SHARE, 2)];
    expect(keys(approvalAsks(items, { latestTurn: 3, blocked: false }))).toEqual(["sharing:first"]);
  });
});
