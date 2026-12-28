import { afterEach, describe, expect, it } from "vitest";
import { mockSessionHistory } from "./api";
import { READING_BACK, chatViewState } from "./chatViewState";
import { HistoryCursors, RETAINED_HISTORY_ENTRIES, detailsMatchHistory, foldHistory, forestFromHistory, historyFromSnapshot, joinsHeld, withDetails } from "./sessionHistory";
import type { SessionEntry, SessionForestSnapshot } from "./types";

const entry = (sessionId: string, sequence: number, kind: string, parent: number | null = sequence - 1): SessionEntry => ({
  id: `${sessionId}-${sequence}`, sessionId, parentEntryId: parent && parent > 0 ? `${sessionId}-${parent}` : null, sequence,
  semanticSchemaVersion: 1, kind, payload: { text: `${sessionId} ${sequence}` }, providerEventId: null,
  contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-12-20T00:00:00Z",
} as unknown as SessionEntry);

/** `turns` turns of `user.message` then `size - 1` tool or reply entries. */
function chain(sessionId: string, turns: number, size: number): SessionEntry[] {
  const entries: SessionEntry[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    for (let step = 0; step < size; step += 1) {
      const sequence = entries.length + 1;
      entries.push(entry(sessionId, sequence, step === 0 ? "user.message" : step === size - 1 ? "assistant.message" : "command.completed"));
    }
  }
  return entries;
}

const head = (sessionId: string, activeEntryId: string, updatedAt = "t1") => ({
  sessionId, activeEntryId, nativeProviderSessionId: null, restorationMode: "fresh", resumeEligibility: "fresh", latestCheckpointEntryId: null, updatedAt,
}) as SessionForestSnapshot["head"];

function snapshot(sessionId: string, entries: SessionEntry[]): SessionForestSnapshot {
  return forestFromHistory(sessionId, entries, head(sessionId, entries.at(-1)!.id));
}

describe("forestFromHistory", () => {
  it("draws history before details, with divergence unknown until it is checked", () => {
    const entries = chain("s", 2, 3);
    const value = forestFromHistory("s", entries, head("s", "s-6"));
    expect(value.entries).toBe(entries);
    expect(value.head?.activeEntryId).toBe("s-6");
    expect(value.repositoryDivergence.status).toBe("unknown");
    expect(value.workerRuntimes).toEqual([]);
    expect(value.completion).toBeNull();
    expect(value.entryWindow).toEqual({ returned: 6, total: 6, trimmedPayloads: 0 });
  });

  it("takes the details' surroundings but keeps the history's entries and head", () => {
    const entries = chain("s", 2, 3);
    const shown = forestFromHistory("s", entries, head("s", "s-6"));
    const details = { ...snapshot("s", entries.slice(-1)), repositoryDivergence: { status: "diverged", selectedState: null, currentState: { status: "unavailable" } }, head: head("s", "s-7", "t2") } as SessionForestSnapshot;
    const value = withDetails(shown, details);
    expect(value.entries).toBe(entries);
    expect(value.head?.activeEntryId).toBe("s-6");
    expect(value.repositoryDivergence.status).toBe("diverged");
    // Another chat's details never land on this one.
    expect(withDetails(shown, { ...details, sessionId: "t" })).toBe(shown);
  });
});

describe("foldHistory", () => {
  afterEach(() => chatViewState.clear());

  it("merges newer turns that join what is shown, keeping every row the reader had", () => {
    const all = chain("s", 6, 4);
    const shown = snapshot("s", all.slice(0, 16));
    const value = foldHistory(shown, "s", all.slice(12), head("s", "s-24", "t2"));
    expect(value.entries.map(item => item.sequence)).toEqual(all.map(item => item.sequence));
    expect(value.head?.updatedAt).toBe("t2");
  });

  it("keeps the shown array when nothing changed, so the transcript is not re-projected", () => {
    const all = chain("s", 3, 4);
    const shown = snapshot("s", all);
    expect(foldHistory(shown, "s", all.slice(4), head("s", "s-12")).entries).toBe(shown.entries);
  });

  it("replaces what is shown when newer turns do not join it: never a gap in the middle", () => {
    const all = chain("s", 10, 4);
    const shown = snapshot("s", all.slice(0, 8));
    const value = foldHistory(shown, "s", all.slice(32), head("s", "s-40"));
    expect(value.entries.map(item => item.sequence)).toEqual(all.slice(32).map(item => item.sequence));
  });

  it("never folds another chat's history into this one", () => {
    const shown = snapshot("t", chain("t", 2, 3));
    const mine = chain("s", 1, 3);
    expect(foldHistory(shown, "s", mine, head("s", "s-3")).entries).toBe(mine);
  });

  it("keeps a growing chat bounded across many refreshes, cut at a turn", () => {
    // A live chat adding a 40-entry turn between polls, each poll reading the
    // newest 160 entries: 100 polls used to leave 4,000+ entries held.
    const all = chain("s", 104, 40);
    let shown = snapshot("s", all.slice(0, 160));
    for (let poll = 1; poll <= 100; poll += 1) {
      const end = 160 + poll * 40;
      shown = foldHistory(shown, "s", all.slice(end - 160, end), head("s", all[end - 1]!.id, `t${poll}`));
    }
    expect(shown.entries.length).toBeLessThanOrEqual(RETAINED_HISTORY_ENTRIES);
    expect(shown.entries.length).toBeGreaterThan(RETAINED_HISTORY_ENTRIES - 40);
    expect(shown.entries[0]!.kind).toBe("user.message");
    expect(shown.entries.at(-1)!.id).toBe(all[160 + 100 * 40 - 1]!.id);
    const sequences = shown.entries.map(item => item.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(new Set(sequences).size).toBe(sequences.length);
  });

  it("drops nothing while the reader is scrolled up, and trims once they follow again", () => {
    const all = chain("s", 60, 40);
    const held = snapshot("s", all.slice(0, 2000));
    chatViewState.set("s", READING_BACK, true);
    const reading = foldHistory(held, "s", all.slice(1880, 2040), head("s", all[2039]!.id, "t2"));
    expect(reading.entries).toEqual(all.slice(0, 2040));
    chatViewState.set("s", READING_BACK, undefined);
    const following = foldHistory(reading, "s", all.slice(1920, 2080), head("s", all[2079]!.id, "t3"));
    expect(following.entries.length).toBeLessThanOrEqual(RETAINED_HISTORY_ENTRIES);
    expect(following.entries[0]!.kind).toBe("user.message");
    expect(following.entries.at(-1)!.id).toBe(all[2079]!.id);
  });

  it("does not join a branch that left the held one further back", () => {
    const trunk = chain("s", 3, 4);
    const shown = snapshot("s", trunk);
    // A fork from entry 6: its first entry follows 6, not the newest held.
    const fork = [entry("s", 13, "user.message", 6), entry("s", 14, "assistant.message")];
    const value = foldHistory(shown, "s", fork, head("s", "s-14", "t2"));
    expect(value.entries.map(item => item.sequence)).toEqual([13, 14]);
  });
});

describe("historyFromSnapshot", () => {
  it("reads a full snapshot as a first page, from a daemon without history pages", () => {
    const entries = chain("s", 2, 3);
    const details = { ...snapshot("s", entries), entryWindow: { returned: 6, total: 6, trimmedPayloads: 2 } } as SessionForestSnapshot;
    const page = historyFromSnapshot(details);
    expect(page.entries).toBe(entries);
    expect(page.head?.activeEntryId).toBe("s-6");
    expect(page.olderCursor).toBeNull();
    expect(page.trimmedPayloads).toBe(2);
  });
});

describe("joinsHeld", () => {
  it("joins at the root, at a held entry, or just after one", () => {
    const all = chain("s", 3, 3);
    const held = all.slice(0, 4);
    expect(joinsHeld(all.slice(0, 2), [])).toBe(true);
    expect(joinsHeld(all.slice(3), held)).toBe(true);
    expect(joinsHeld(all.slice(4), held)).toBe(true);
    expect(joinsHeld(all.slice(5), held)).toBe(false);
  });
});

describe("detailsMatchHistory", () => {
  it("trusts the pair only when the details saw the history's head and newest entry", () => {
    const all = chain("s", 2, 3);
    const page = { head: head("s", "s-6"), entries: all };
    expect(detailsMatchHistory(snapshot("s", all.slice(-1)), page)).toBe(true);
    // A turn landed between the two reads.
    const ahead = [...all, entry("s", 7, "user.message")];
    expect(detailsMatchHistory({ ...snapshot("s", ahead.slice(-1)), head: head("s", "s-7") }, page)).toBe(false);
    // The head moved (a rewind) without a new entry.
    expect(detailsMatchHistory({ ...snapshot("s", all.slice(-1)), head: head("s", "s-6", "t2") }, page)).toBe(false);
  });
});

describe("HistoryCursors", () => {
  it("remembers where each page pages back from, bounded per chat and across chats", () => {
    const cursors = new HistoryCursors(2, 2);
    const page = (id: string, oldest: number) => ({ entries: [entry(id, oldest, "user.message")], olderCursor: `c-${oldest}` });
    cursors.remember("a", page("a", 10));
    cursors.remember("a", page("a", 5));
    cursors.remember("a", page("a", 1));
    expect(cursors.get("a", "a-10")).toBeUndefined();
    expect(cursors.get("a", "a-5")).toBe("c-5");
    cursors.remember("b", page("b", 3));
    cursors.remember("c", page("c", 3));
    expect(cursors.get("a", "a-5")).toBeUndefined();
    expect(cursors.get("c", "c-3")).toBe("c-3");
    // A page that reached the root has nothing to page back to.
    cursors.remember("c", { entries: [entry("c", 1, "user.message")], olderCursor: null as unknown as string });
    expect(cursors.get("c", "c-1")).toBeUndefined();
    cursors.drop("c", "c-3");
    expect(cursors.get("c", "c-3")).toBeUndefined();
    cursors.remember("b", page("b", 2));
    cursors.forget("b");
    expect(cursors.get("b", "b-2")).toBeUndefined();
  });
});

describe("mockSessionHistory", () => {
  const all = chain("s", 10, 9);
  const forest = snapshot("s", all);

  it("cuts on whole turns and pages back to the root exactly once", () => {
    const seen: number[] = [];
    let page = mockSessionHistory(forest, { maxEntries: 20 });
    expect(page.entries[0]!.kind).toBe("user.message");
    expect(page.entries).toHaveLength(18);
    seen.unshift(...page.entries.map(item => item.sequence));
    let pages = 1;
    while (page.olderCursor) {
      page = mockSessionHistory(forest, { cursor: page.olderCursor, maxEntries: 20 });
      seen.unshift(...page.entries.map(item => item.sequence));
      pages += 1;
    }
    expect(pages).toBe(5);
    expect(seen).toEqual(all.map(item => item.sequence));
  });

  it("refuses a cursor it did not issue", () => {
    expect(() => mockSessionHistory(forest, { cursor: "h1.nope" })).toThrow(/cursor/);
  });
});
