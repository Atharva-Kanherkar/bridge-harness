import { describe, expect, it, vi } from "vitest";
import type { AppStateDelta } from "./protocol/generated/protocol";
import type { BridgeState, Session } from "./types";
import { applyAppStateDelta, createAppStateReader, createAppStateWindowReader } from "./appStateDelta";

const session = (id: string, title = id): Session => ({ id, title } as unknown as Session);
const state = (...sessions: Session[]): BridgeState => ({ projects: [], workspaces: [], sessions, events: [] });
const change = (since: string, revision: string, patch: Partial<AppStateDelta> = {}): AppStateDelta =>
  ({ revision, since, sessions: [], removedSessionIds: [], ...patch });
const whole = (revision: string, full: BridgeState): AppStateDelta => ({ revision, full, sessions: [], removedSessionIds: [] });

describe("applyAppStateDelta", () => {
  it("replaces changed sessions in place, appends new ones and drops removed ones", () => {
    const a = session("a"), b = session("b"), c = session("c");
    const next = applyAppStateDelta(state(a, b, c), change("r1", "r2", {
      sessions: [session("c", "C renamed"), session("d"), session("e")],
      removedSessionIds: ["b"],
    }));
    expect(next.sessions.map(item => [item.id, item.title])).toEqual([["a", "a"], ["c", "C renamed"], ["d", "d"], ["e", "e"]]);
    expect(next.sessions[0]).toBe(a);
  });

  it("keeps lists the change does not carry, and replaces the ones it does", () => {
    const held = state(session("a"));
    const events = [{ id: 1, source: "core", kind: "k", entityId: "a", body: "{}", createdAt: "now" }] as BridgeState["events"];
    const next = applyAppStateDelta(held, change("r1", "r2", { events }));
    expect(next.events).toBe(events);
    expect(next.projects).toBe(held.projects);
    expect(next.sessions).toEqual(held.sessions);
  });

  it("returns the held document itself when nothing changed", () => {
    const held = state(session("a"));
    expect(applyAppStateDelta(held, change("r1", "r1"))).toBe(held);
  });

  it("takes a whole answer as is", () => {
    const full = state(session("z"));
    expect(applyAppStateDelta(state(session("a")), whole("r9", full))).toBe(full);
  });

  it("refuses a change without the document it applies to", () => {
    expect(() => applyAppStateDelta(undefined, change("r1", "r2"))).toThrow();
  });
});

describe("createAppStateReader", () => {
  const notMissing = () => false;

  it("reads whole first, then asks for changes since what it holds", async () => {
    const readDelta = vi.fn()
      .mockResolvedValueOnce(whole("r1", state(session("a"))))
      .mockResolvedValueOnce(change("r1", "r2", { sessions: [session("b")] }));
    const read = createAppStateReader(readDelta, vi.fn(), notMissing);
    expect((await read()).sessions.map(item => item.id)).toEqual(["a"]);
    expect((await read()).sessions.map(item => item.id)).toEqual(["a", "b"]);
    expect(readDelta.mock.calls).toEqual([[undefined], ["r1"]]);
  });

  it("applies a change to the revision it names, not the newest one held", async () => {
    let answer: AppStateDelta = whole("r1", state(session("a")));
    const readDelta = vi.fn(async () => answer);
    const read = createAppStateReader(readDelta, vi.fn(), notMissing);
    await read();
    answer = change("r1", "r2", { sessions: [session("b")] });
    await read();
    // An overlapping read that started from r1 answers against r1.
    answer = change("r1", "r3", { sessions: [session("c")] });
    expect((await read()).sessions.map(item => item.id)).toEqual(["a", "c"]);
  });

  it("rereads whole when the named revision is not held", async () => {
    const readDelta = vi.fn()
      .mockResolvedValueOnce(change("gone", "r2", { sessions: [session("b")] }))
      .mockResolvedValueOnce(whole("r2", state(session("a"), session("b"))));
    const read = createAppStateReader(readDelta, vi.fn(), notMissing);
    expect((await read()).sessions.map(item => item.id)).toEqual(["a", "b"]);
    expect(readDelta.mock.calls).toEqual([[undefined], [undefined]]);
  });

  it("falls back to whole reads for good when the host has no delta method", async () => {
    const readDelta = vi.fn().mockRejectedValue(new Error("unknown method state/get_app_state_delta"));
    const readWhole = vi.fn().mockResolvedValue(state(session("a")));
    const read = createAppStateReader(readDelta, readWhole, error => String(error).includes("unknown method"));
    await read();
    await read();
    expect(readDelta).toHaveBeenCalledTimes(1);
    expect(readWhole).toHaveBeenCalledTimes(2);
  });

  it("passes any other failure on and keeps reading changes", async () => {
    const readDelta = vi.fn()
      .mockRejectedValueOnce(new Error("daemon unreachable"))
      .mockResolvedValueOnce(whole("r1", state(session("a"))));
    const readWhole = vi.fn();
    const read = createAppStateReader(readDelta, readWhole, notMissing);
    await expect(read()).rejects.toThrow("daemon unreachable");
    expect((await read()).sessions).toHaveLength(1);
    expect(readWhole).not.toHaveBeenCalled();
  });

  it("runs one read at a time, and shares the next among calls made meanwhile", async () => {
    const answers: ((delta: AppStateDelta) => void)[] = [];
    const readDelta = vi.fn(() => new Promise<AppStateDelta>(resolve => { answers.push(resolve); }));
    const read = createAppStateReader(readDelta, vi.fn(), notMissing);
    const landed: string[] = [];
    const draw = (next: BridgeState) => { landed.push(next.sessions[0].title ?? ""); };
    const first = read().then(draw);
    const second = read().then(draw);
    const third = read().then(draw);
    expect(readDelta).toHaveBeenCalledTimes(1);
    answers[0](whole("r1", state(session("a", "old"))));
    await first;
    await vi.waitFor(() => expect(readDelta).toHaveBeenCalledTimes(2));
    answers[1](whole("r2", state(session("a", "new"))));
    await Promise.all([second, third]);
    expect(landed).toEqual(["old", "new", "new"]);
  });

  it("still runs the waiting read when the one before it fails", async () => {
    const readDelta = vi.fn()
      .mockRejectedValueOnce(new Error("daemon unreachable"))
      .mockResolvedValueOnce(whole("r1", state(session("a"))));
    const read = createAppStateReader(readDelta, vi.fn(), notMissing);
    const first = read();
    const second = read();
    await expect(first).rejects.toThrow("daemon unreachable");
    expect((await second).sessions).toHaveLength(1);
  });
});

describe("createAppStateWindowReader", () => {
  const counts = (count: number) => ({ settledLimit: 25, olderSettled: [{ workspaceId: "w", count }] });

  it("carries the window with each document and applies changes within one limit", async () => {
    const readDelta = vi.fn()
      .mockResolvedValueOnce({ ...whole("r1", state(session("a"))), window: counts(3) })
      .mockResolvedValueOnce({ ...change("r1", "r2", { sessions: [session("b")] }), window: counts(2) });
    const read = createAppStateWindowReader(readDelta);
    expect(await read(25)).toEqual({ state: state(session("a")), window: counts(3) });
    const next = await read(25);
    expect(next.state.sessions.map(item => item.id)).toEqual(["a", "b"]);
    expect(next.window).toEqual(counts(2));
    expect(readDelta.mock.calls).toEqual([[undefined, 25], ["r1", 25]]);
  });

  it("starts a new limit from a whole document", async () => {
    const readDelta = vi.fn()
      .mockResolvedValueOnce({ ...whole("r1", state(session("a"))), window: counts(3) })
      .mockResolvedValueOnce({ ...whole("r2", state(session("a"), session("b"))), window: counts(0) });
    const read = createAppStateWindowReader(readDelta);
    await read(25);
    await read(50);
    expect(readDelta.mock.calls).toEqual([[undefined, 25], [undefined, 50]]);
  });

  it("reads a host that answers without a window as the whole list", async () => {
    const read = createAppStateWindowReader(vi.fn().mockResolvedValueOnce(whole("r1", state(session("a")))));
    expect((await read(25)).window).toBeNull();
  });

  it("asks a read queued behind another with the newest limit", async () => {
    let release!: () => void;
    const readDelta = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ ...whole("r1", state()), window: counts(9) }); }))
      .mockResolvedValue({ ...whole("r2", state()), window: counts(0) });
    const read = createAppStateWindowReader(readDelta);
    const first = read(25);
    const second = read(50);
    const third = read(75);
    release();
    await first;
    expect(await second).toBe(await third);
    expect(readDelta.mock.calls).toEqual([[undefined, 25], [undefined, 75]]);
  });
});
