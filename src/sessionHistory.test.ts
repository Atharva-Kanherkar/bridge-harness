import { describe, expect, it } from "vitest";
import { mockSessionHistory } from "./api";
import { HistoryCursors, detailsMatchHistory, foldHistory, forestFromHistory, joinsHeld, withDetails } from "./sessionHistory";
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
});

describe("joinsHeld", () => {
  it("joins at the root, at a held entry, or just after one", () => {
    const all = chain("s", 3, 3);
    const held = new Set(all.slice(0, 4).map(item => item.id));
    expect(joinsHeld(all.slice(0, 2), new Set())).toBe(true);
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
