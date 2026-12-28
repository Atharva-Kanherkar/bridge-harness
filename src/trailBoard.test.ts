import { describe, expect, it } from "vitest";
import type { SessionPullRequest, TrailSummary } from "./protocol/generated/protocol";
import type { Session } from "./types";
import { questionText, trailBoard, type BoardInput, type BoardSection } from "./trailBoard";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

const chat = (id: string, hours = 1, fields: Partial<Session> = {}): Session => ({
  id, workspaceId: "w", harness: "claude", label: "Chat", title: `Chat ${id}`, status: "idle", startedAt: ago(hours), endedAt: null, ...fields,
} as Session);

const trail = (id: string, sessionIds: string[], fields: Partial<TrailSummary> = {}): TrailSummary => ({
  id, title: `Trail ${id}`, state: "inProgress", stage: 2, harnesses: [], sessionIds, memberCount: sessionIds.length,
  createdAt: ago(1_000), updatedAt: ago(0), ...fields,
});

const pull = (number: number, fields: Partial<SessionPullRequest> = {}, checks: Partial<SessionPullRequest["checks"]> = {}): SessionPullRequest => ({
  number, url: `https://github.com/o/r/pull/${number}`, state: "open", isDraft: false, title: "T", headBranch: "b", headSha: "s", stale: false,
  attachedAt: ago(1), attribution: "manual", checkDetails: [],
  checks: { total: 4, passed: 4, failed: 0, queued: 0, inProgress: 0, skipped: 0, ...checks },
  ...fields,
} as SessionPullRequest);

const board = (input: Partial<BoardInput>, known?: Session[]) => trailBoard({ chats: [], trails: [], now: NOW, ...input }, known);
const shape = (sections: BoardSection[]) => Object.fromEntries(sections.map(section => [section.key, section.items.map(item => item.kind === "chat" ? item.chat.id : `${item.trail.id}: ${item.line.text}`)]));

describe("trailBoard", () => {
  it("puts what needs the person first and says why", () => {
    const sections = board({
      chats: [chat("ask", 1, { status: "waiting" }), chat("build"), chat("old", 200), chat("merged"), chat("alone")],
      trails: [trail("a", ["ask"]), trail("b", ["build"]), trail("c", ["old"]), trail("d", ["merged"], { state: "shipped" })],
    });
    expect(sections.map(section => section.label)).toEqual(["Needs you", "Moving", "Loose chats", "Quiet", "Done"]);
    expect(shape(sections)).toEqual({
      needsYou: ["a: Waiting for your answer"],
      moving: ["b: 1 chat · 1h"],
      loose: ["alone"],
      quiet: ["c: 1 chat · 8d"],
      done: ["d: Merged"],
    });
  });

  it.each([
    ["a waiting chat", { status: "waiting" }, undefined, undefined, "Waiting for your answer"],
    ["an unread request from a worker", {}, "needsYou", undefined, "Waiting for your answer"],
    ["a failed chat", { status: "failed" }, undefined, undefined, "A chat failed"],
    ["a chat that was cut off", { status: "stopped", stopReason: "interrupted" }, undefined, undefined, "A chat was cut off"],
    ["failed checks", {}, undefined, pull(7, {}, { failed: 1, passed: 3 }), "Checks failed on #7"],
    ["merge conflicts", {}, undefined, pull(7, { mergeability: "conflicting" }), "#7 has merge conflicts"],
    ["a pull request ready to merge", {}, undefined, pull(7), "#7 is ready to merge"],
  ] as const)("a trail needs the person for %s", (_, fields, unread, pr, text) => {
    const sections = board({
      chats: [chat("a", 1, fields as Partial<Session>), chat("b", 1)],
      trails: [trail("t", ["a", "b"])],
      unread: unread ? { a: unread } : {},
      pullRequests: pr ? { a: [pr], b: [pr] } : {},
    });
    expect(shape(sections)).toEqual({ needsYou: [`t: ${text}`] });
  });

  it("asks nothing about a pull request someone is working on, a draft, or one long forgotten", () => {
    const failing = pull(7, {}, { failed: 1, passed: 3 });
    expect(shape(board({ chats: [chat("a", 1, { status: "working" })], trails: [trail("t", ["a"])], pullRequests: { a: [failing] } }))).toEqual({ moving: ["t: 1 chat working"] });
    expect(shape(board({ chats: [chat("a")], trails: [trail("t", ["a"])], pullRequests: { a: [pull(7, { isDraft: true })] } }))).toEqual({ moving: ["t: 1 chat · 1h"] });
    expect(shape(board({ chats: [chat("a", 24 * 20)], trails: [trail("t", ["a"], { state: "needsYou", needsYouReason: "x" })], pullRequests: { a: [failing] } }))).toEqual({ quiet: ["t: 1 chat · 20d"] });
  });

  it("a working agent under a chat keeps its trail moving", () => {
    expect(shape(board({ chats: [chat("a", 100)], trails: [trail("t", ["a"], { state: "shipped" })], liveAgents: new Map([["a", ["w"]]]) }))).toEqual({ moving: ["t: 1 chat working"] });
  });

  it("the chat that waits leads its trail and opens it; a pull request alone does not", () => {
    const [waits] = board({ chats: [chat("new"), chat("asks", 9, { status: "waiting" })], trails: [trail("t", ["new", "asks"])] });
    expect(waits.items[0]).toMatchObject({ asks: true, chats: [{ id: "asks" }, { id: "new" }] });
    const [ready] = board({ chats: [chat("a")], trails: [trail("t", ["a"])], pullRequests: { a: [pull(7)] } });
    expect(ready.items[0]).toMatchObject({ asks: false });
  });

  it("running checks are moving, and the core's own reason is shown when the sidebar has none", () => {
    expect(shape(board({ chats: [chat("a", 100)], trails: [trail("t", ["a"])], pullRequests: { a: [pull(7, {}, { inProgress: 1, passed: 3 })] } }))).toEqual({ moving: ["t: Checks running on #7"] });
    expect(shape(board({ chats: [chat("a")], trails: [trail("t", ["a"], { state: "needsYou", needsYouReason: "A draft to Slack is not sent" })] }))).toEqual({ needsYou: ["t: A draft to Slack is not sent"] });
  });

  it("shipped is done unless a chat still waits", () => {
    const shipped = trail("t", ["a"], { state: "shipped" });
    expect(shape(board({ chats: [chat("a")], trails: [shipped] }))).toEqual({ done: ["t: Merged"] });
    expect(shape(board({ chats: [chat("a", 1, { status: "waiting" })], trails: [shipped] }))).toEqual({ needsYou: ["t: Waiting for your answer"] });
  });

  it("old chats go quiet, and one with a question or an unread reply does not", () => {
    const old = [chat("old", 100), chat("asked", 100), chat("unread", 100), chat("broken", 100, { status: "failed" })];
    expect(shape(board({ chats: old, unread: { unread: "finished" }, suggestions: [{ sessionId: "asked", trailId: "t", title: "X" }] }))).toEqual({ loose: ["asked", "unread"], quiet: ["broken", "old"] });
  });

  it("a pinned chat still counts for its trail but is not listed twice", () => {
    const pinned = chat("pinned", 1, { status: "waiting" });
    const [section] = board({ chats: [chat("b")], trails: [trail("t", ["pinned", "b"])] }, [pinned, chat("b")]);
    expect(section.key).toBe("needsYou");
    expect(section.items[0].kind === "trail" && section.items[0].chats.map(item => item.id)).toEqual(["b"]);
  });

  it("counts the chats its row opens to, not every record on the trail", () => {
    const shown = [chat("a"), chat("b")];
    expect(shape(board({ chats: shown, trails: [trail("t", ["a", "b", "archived", "worker", "pinned"])] }, [...shown, chat("pinned")]))).toEqual({ moving: ["t: 2 chats · 1h"] });
    expect(shape(board({ chats: [], trails: [trail("t", ["pinned"])] }, [chat("pinned")]))).toEqual({ moving: ["t: No chats here · 1h"] });
  });

  it("filtering drops trails with nothing left in them, and an empty trail is listed otherwise", () => {
    expect(board({ trails: [trail("t", ["gone"])], filtering: true })).toEqual([]);
    expect(shape(board({ trails: [trail("t", [])] }))).toEqual({ quiet: ["t: No chats here · 41d"] });
    expect(board({ trails: [trail("t", [], { archivedAt: ago(1) })] })).toEqual([]);
  });

  it("every chat is in exactly one place, whatever the mix", () => {
    let seed = 7;
    const next = (bound: number) => (seed = (seed * 48_271) % 2_147_483_647) % bound;
    const statuses = ["idle", "working", "waiting", "failed", "stopped", "completed"] as const;
    for (let round = 0; round < 400; round += 1) {
      const chats = Array.from({ length: next(14) }, (_, index) => chat(`c${index}`, next(400), { status: statuses[next(statuses.length)], startedAt: next(9) ? ago(next(400)) : null }));
      const trails = Array.from({ length: next(5) }, (_, index) => trail(`t${index}`, [], { state: (["needsYou", "inProgress", "shipped"] as const)[next(3)], archivedAt: next(4) ? undefined : ago(1) }));
      for (const item of chats) if (trails.length && next(2)) trails[next(trails.length)].sessionIds.push(item.id);
      if (trails.length) trails[0].sessionIds.push("not-in-the-list");
      const shown = chats.filter(() => next(5) > 0);
      const sections = board({ chats: shown, trails, filtering: next(2) === 0 }, chats);
      const listed = sections.flatMap(section => section.items.flatMap(item => item.kind === "chat" ? [item.chat.id] : item.chats.map(found => found.id)));
      expect([...listed].sort()).toEqual(shown.map(item => item.id).sort());
    }
  });
});

describe("questionText", () => {
  it("names the trail, or the other chat by the name the person sees", () => {
    expect(questionText({ sessionId: "a", trailId: "t", title: "Docs dark mode" }, () => undefined)).toBe("Part of “Docs dark mode”?");
    expect(questionText({ sessionId: "a", withSessionId: "b", title: "Docs dark mode" }, id => id === "b" ? "White code blocks" : undefined)).toBe("Same work as “White code blocks”?");
    expect(questionText({ sessionId: "a", withSessionId: "b", title: "Docs dark mode" }, () => undefined)).toBe("Same work as “Docs dark mode”?");
  });
});
