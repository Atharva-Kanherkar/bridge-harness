import { describe, expect, it } from "vitest";
import type { Session, WorkerRuntimeRecord } from "../../types";
import { entryStatus, forestRootsFor, offBoardWorkers, sortEntries, workerEntriesFor } from "./workerEntries";

const session = (id: string, status: Session["status"], extra: Partial<Session> = {}): Session => ({
  id, label: `Chat ${id}`, status, harness: "claude", kind: "chat", metricSource: "provider", continuationFidelity: "full", restorationMode: "fresh", startedAt: "2026-01-01T00:00:00Z", ...extra,
} as Session);
const runtime = (sessionId: string, lifecycleState: string, extra: Record<string, unknown> = {}): WorkerRuntimeRecord => ({ sessionId, lifecycleState, resultStatus: "pending", ...extra } as unknown as WorkerRuntimeRecord);
const byId = (...list: WorkerRuntimeRecord[]) => new Map(list.map(item => [item.sessionId, item]));
const ids = (entries: { session: Session }[]) => entries.map(entry => entry.session.id);

describe("entryStatus", () => {
  it("lets the live session decide working or waiting", () => {
    expect(entryStatus(session("w", "working", { parentSessionId: "o" }), runtime("w", "warm")).tone).toBe("working");
    expect(entryStatus(session("w", "working", { parentSessionId: "o" }), runtime("w", "checkpointing")).tone).toBe("working");
    expect(entryStatus(session("w", "waiting", { parentSessionId: "o" }), runtime("w", "working"))).toEqual({ tone: "waiting", label: "NEEDS YOU" });
    expect(entryStatus(session("w", "completed", { parentSessionId: "o" }), runtime("w", "waiting", { waitingReason: "permission_requested" })).tone).toBe("done");
  });

  it("adds the reason only when the runtime says waiting too", () => {
    const waiting = entryStatus(session("w", "waiting", { parentSessionId: "o" }), runtime("w", "waiting", { waitingReason: "question_requested" }));
    expect(waiting.detail).toBe("waiting: question requested");
  });

  it("leaves failed, stalled and attention to the runtime", () => {
    const failed = runtime("w", "working", { resultStatus: "reported", lastResult: { status: "failed", summary: "boom" } });
    expect(entryStatus(session("w", "working", { parentSessionId: "o" }), failed).tone).toBe("failed");
  });
});

describe("workerEntriesFor", () => {
  const tree = [session("o", "working"), session("a", "working", { parentSessionId: "o" }), session("b", "waiting", { parentSessionId: "o" }), session("c", "completed", { parentSessionId: "o" }), session("d", "working", { parentSessionId: "c" })];

  it("lists active workers at any depth, waiting first, and never a finished one", () => {
    expect(ids(workerEntriesFor("o", tree, byId()))).toEqual(["b", "a", "d"]);
  });

  it("reads a worker with no runtime from its live session", () => {
    expect(workerEntriesFor("o", tree, byId()).map(entry => entry.status.tone)).toEqual(["waiting", "working", "working"]);
  });
});

describe("sortEntries", () => {
  it("returns a new array and does not touch its input", () => {
    const entries = workerEntriesFor("o", [session("o", "working"), session("a", "working", { parentSessionId: "o" }), session("b", "waiting", { parentSessionId: "o" })], byId());
    const input = [...entries].reverse();
    expect(ids(sortEntries(input))).toEqual(["b", "a"]);
    expect(ids(input)).toEqual(["a", "b"]);
  });
});

describe("offBoardWorkers", () => {
  const sessions = [
    session("x", "working"), session("xw", "working", { parentSessionId: "x" }),
    session("p1", "ready", { title: "Busy" }), session("r1", "working", { parentSessionId: "p1" }), session("r2", "working", { parentSessionId: "p1" }),
    session("p2", "ready", { title: "Quiet" }), session("q", "waiting", { parentSessionId: "p2" }),
  ];

  it("lists every worker with no tile or card in one order, naming its chat", () => {
    const entries = offBoardWorkers(sessions, byId(), new Set(["x"]));
    expect(ids(entries)).toEqual(["q", "r1", "r2"]);
    expect(entries.map(entry => entry.from)).toEqual(["Quiet", "Busy", "Busy"]);
  });

  it("leaves out a worker whose chat, or a chat between them, is on the board", () => {
    const nested = [...sessions, session("mid", "working", { parentSessionId: "p1" }), session("deep", "working", { parentSessionId: "mid" })];
    const entries = offBoardWorkers(nested, byId(), new Set(["x", "mid"]));
    expect(ids(entries)).not.toContain("deep");
    expect(ids(entries)).not.toContain("xw");
  });

  it("includes the workers of a chat that is not on the board, such as a dismissed one", () => {
    const withDismissed = [session("p", "working", { title: "Closed" }), session("pw", "working", { parentSessionId: "p" })];
    expect(ids(offBoardWorkers(withDismissed, byId(), new Set()))).toEqual(["pw"]);
  });

  it("names no chat for a worker whose parent is not in the list", () => {
    const [entry] = offBoardWorkers([session("lost", "working", { parentSessionId: "gone" })], byId(), new Set());
    expect(entry.session.id).toBe("lost");
    expect(entry.from).toBeUndefined();
    expect(entry.text).not.toContain(" in ");
  });

  it("shares no worker with a tile's own strip", () => {
    const onBoard = new Set(["x"]);
    const tile = ids(workerEntriesFor("x", sessions, byId()));
    const strip = ids(offBoardWorkers(sessions, byId(), onBoard));
    expect(tile.filter(id => strip.includes(id))).toEqual([]);
  });

  it("does not list a finished worker", () => {
    expect(offBoardWorkers([session("p", "ready"), session("done", "completed", { parentSessionId: "p" })], byId(), new Set())).toEqual([]);
  });
});

describe("forestRootsFor", () => {
  const sessions = [session("p1", "ready"), session("a", "working", { parentSessionId: "p1" }), session("p2", "ready"), session("b", "working", { parentSessionId: "p2" })];

  it("gives each chat its own part, which moves only when that chat's workers change", () => {
    const before = forestRootsFor(sessions, new Set());
    const after = forestRootsFor(sessions.map(item => item.id === "a" ? { ...item, status: "waiting" as const } : item), new Set());
    expect([...before.keys()]).toEqual(["p1", "p2"]);
    expect(after.get("p1")).not.toBe(before.get("p1"));
    expect(after.get("p2")).toBe(before.get("p2"));
  });

  it("skips a chat whose forest a tile is loading", () => {
    expect([...forestRootsFor(sessions, new Set(["p1"])).keys()]).toEqual(["p2"]);
  });
});
