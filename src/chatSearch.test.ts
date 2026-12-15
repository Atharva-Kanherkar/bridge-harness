import { describe, expect, it } from "vitest";
import { canSearchDeeper, parseFindCommand } from "./chatSearch";
import type { SearchChatsResult } from "./protocol/generated/protocol";

const result = (overrides: Partial<SearchChatsResult> = {}): SearchChatsResult => ({
  query: "stall",
  hits: [{ sessionId: "a", title: "A", harness: "codex", lastActiveAt: "2026-09-29T00:00:00Z", matchCount: 2, snippet: "", score: 1, why: "topic matches", archived: false, ended: false }],
  stage: "index",
  confident: false,
  deepAvailable: true,
  terms: ["stall"],
  elapsedMs: 3,
  modelTokens: 0,
  toolCalls: 0,
  ...overrides,
});

describe("parseFindCommand", () => {
  it("reads the query of a /find turn and ignores everything else", () => {
    expect(parseFindCommand("/find the plugins stall")).toBe("the plugins stall");
    expect(parseFindCommand("  /FIND  last week  ")).toBe("last week");
    expect(parseFindCommand("/find")).toBe("");
    expect(parseFindCommand("/finder")).toBeNull();
    expect(parseFindCommand("please /find x")).toBeNull();
  });
});

// Enter opens the selected card. Search deeper is an explicit action, offered
// only while the index is unsure and the deep stage may run.
describe("canSearchDeeper", () => {
  it("is offered when the index is unsure and deep search can run, with or without hits", () => {
    expect(canSearchDeeper(result())).toBe(true);
    expect(canSearchDeeper(result({ hits: [] }))).toBe(true);
  });

  it("is not offered for a confident answer, a disabled deep stage, or a deep answer", () => {
    expect(canSearchDeeper(result({ confident: true }))).toBe(false);
    expect(canSearchDeeper(result({ deepAvailable: false, detail: "Deeper search is off" }))).toBe(false);
    expect(canSearchDeeper(result({ stage: "model" }))).toBe(false);
    expect(canSearchDeeper(result({ stage: "index_fallback" }))).toBe(false);
    expect(canSearchDeeper(undefined)).toBe(false);
  });
});
