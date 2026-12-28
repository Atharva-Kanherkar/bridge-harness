import { describe, expect, it } from "vitest";
import { DRAFT_FILE_VERSION, parseDraftFile, writeDraftFile, type StoredDraft } from "./draftFile";

const file = (drafts: unknown, version: unknown = DRAFT_FILE_VERSION) => JSON.stringify({ version, drafts });

/** A small seeded generator, so a failing case can be run again. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe("parseDraftFile", () => {
  it("reads nothing from a missing, broken or newer file", () => {
    for (const raw of [null, "", "{", "null", "[]", "7", file({ a: { text: "x" } }, 2), file([]), file(null)]) {
      expect(parseDraftFile(raw).size, String(raw)).toBe(0);
    }
  });

  it("leaves out only the entries that do not parse", () => {
    const drafts = parseDraftFile(file({ good: { text: "kept" }, none: null, number: { text: 4 }, blank: { text: "  " } }));
    expect([...drafts]).toEqual([["good", { text: "kept", imageIds: [] }]]);
  });

  it("keeps a draft whose reply or choices are damaged, without them", () => {
    const drafts = parseDraftFile(file({ a: { text: "kept", replyTo: { excerpt: 3 }, imageIds: ["1", 2, "1"], newChat: "?" } }));
    expect(drafts.get("a")).toEqual({ text: "kept", imageIds: ["1"] });
  });

  it("drops a tool choice it can read only in part", () => {
    const newChat = { workspaceId: "w", toolSelection: { harness: "codex", serversOff: ["one", 2] } };
    expect(parseDraftFile(file({ a: { text: "x", newChat } })).get("a")?.newChat).toEqual({ workspaceId: "w" });
  });

  it("returns everything it wrote", () => {
    const next = random(1881);
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)];
    const words = ["plain", "two\nlines", "\u2028 \ud83d\ude00", "\"quoted\" \\ {}", "\ud800", "  padded  "];
    for (let round = 0; round < 300; round++) {
      const drafts = new Map<string, StoredDraft>();
      for (const id of ["new-chat", "__proto__", "constructor", "7", "id with spaces"]) {
        if (next() < 0.4) continue;
        drafts.set(id, {
          text: pick(words),
          imageIds: next() < 0.5 ? [] : ["a", "b"],
          ...(next() < 0.5 ? { replyTo: [{ excerpt: pick(words), ...(next() < 0.5 ? { entryId: "e" } : {}), ...(next() < 0.5 ? { cited: true } : {}) }] } : {}),
          ...(next() < 0.5 ? { newChat: {
            workspaceId: pick(["w", null]),
            overrides: {
              ...(next() < 0.5 ? { access: pick(["ask", "full"] as const) } : {}),
              ...(next() < 0.5 ? { createWorktree: next() < 0.5 } : {}),
              ...(next() < 0.5 ? { effort: { value: pick(["high", null]) } } : {}),
              ...(next() < 0.5 ? { model: { harness: "codex", model: pick(["m", null]), account: null } } : {}),
              ...(next() < 0.5 ? { target: pick([{ kind: "direct" }, { kind: "agent", agentId: "x" }] as const) } : {}),
            },
            ...(next() < 0.5 ? { toolSelection: { harness: "claude", claudeSkills: { only: ["s"] }, serversOff: [] } } : {}),
            ...(next() < 0.5 ? { autoMode: true } : {}),
          } } : {}),
        });
      }
      const read = parseDraftFile(writeDraftFile(drafts));
      expect(new Map([...read].sort()), `round ${round}`).toEqual(new Map([...drafts].sort()));
    }
  });

  it("never throws, and never returns a value of the wrong type, on damaged files", () => {
    const next = random(42);
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)];
    const names = ["text", "imageIds", "replyTo", "excerpt", "entryId", "newChat", "workspaceId", "overrides", "model", "harness", "effort", "value", "target", "kind", "agentId", "toolSelection", "claudeSkills", "only", "serversOff", "__proto__", "length"];
    const junk = (depth: number): unknown => {
      const roll = next();
      if (depth === 0 || roll < 0.45) return pick<unknown>([null, true, 0, -1, "", "x", "direct", "agent", [], {}]);
      if (roll < 0.6) return Array.from({ length: Math.floor(next() * 4) }, () => junk(depth - 1));
      return Object.fromEntries(Array.from({ length: Math.floor(next() * 8) }, () => [pick(names), junk(depth - 1)]));
    };
    let kept = 0;
    for (let round = 0; round < 3000; round++) {
      let raw = file({ a: { text: pick<unknown>(["x", 1]), replyTo: junk(2), newChat: { workspaceId: junk(0), overrides: junk(3), toolSelection: junk(3) }, imageIds: junk(2) }, b: junk(4) });
      if (next() < 0.3) raw = raw.slice(0, Math.floor(next() * raw.length)) + pick(["", "}", "\u0000", "\""]);
      for (const draft of parseDraftFile(raw).values()) {
        kept++;
        expect(typeof draft.text).toBe("string");
        expect(draft.imageIds.every(id => typeof id === "string")).toBe(true);
        if (draft.replyTo) expect(draft.replyTo.every(target => typeof target.excerpt === "string")).toBe(true);
        const { overrides, workspaceId, toolSelection } = draft.newChat ?? { workspaceId: null };
        expect(workspaceId === null || typeof workspaceId === "string").toBe(true);
        if (overrides?.model) expect(typeof overrides.model.harness).toBe("string");
        if (overrides?.target?.kind === "agent") expect(typeof overrides.target.agentId).toBe("string");
        if (toolSelection) expect(typeof toolSelection.harness).toBe("string");
      }
    }
    expect(kept, "the generator reaches drafts that parse").toBeGreaterThan(500);
  });
});
