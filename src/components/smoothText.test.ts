import { describe, expect, it } from "vitest";
import { dictationRevealStart, MAX_REVEAL_MS, REVEAL_MS, revealDuration, revealedLength, revealStart, stableDictationPrefix } from "./smoothText";

describe("revealedLength", () => {
  it("never reveals past the target", () => {
    for (const elapsed of [0, 1, REVEAL_MS / 2, REVEAL_MS, REVEAL_MS * 10]) {
      expect(revealedLength(3, 40, elapsed)).toBeLessThanOrEqual(40);
    }
  });

  it("drains the whole backlog within the window", () => {
    expect(revealedLength(0, 5_000, REVEAL_MS)).toBe(5_000);
    expect(revealedLength(10, 11, REVEAL_MS)).toBe(11);
  });

  it("moves on every frame, and faster for a bigger backlog", () => {
    expect(revealedLength(0, 1, 16)).toBe(1);
    const small = revealedLength(0, 20, 16);
    const large = revealedLength(0, 2_000, 16);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(small);
  });

  it("starts where it stands and treats a negative clock as no progress", () => {
    expect(revealedLength(12, 30, -50)).toBe(12);
    expect(revealedLength(30, 12, 0)).toBe(12);
  });
});

describe("revealDuration", () => {
  it("keeps a fast stream on the usual window", () => {
    expect(revealDuration(12, 30)).toBe(REVEAL_MS);
    expect(revealDuration(120, 115)).toBe(REVEAL_MS);
    expect(revealDuration(3, 5_000)).toBe(REVEAL_MS);
  });

  it("spreads a coarse burst over the gap it arrived after, up to the ceiling", () => {
    expect(revealDuration(240, 300)).toBe(300);
    expect(revealDuration(240, 3_000)).toBe(MAX_REVEAL_MS);
    expect(revealDuration(40, 3_000)).toBe(240);
  });

  it("treats a negative gap or backlog as nothing to pace", () => {
    expect(revealDuration(-5, 1_000)).toBe(REVEAL_MS);
    expect(revealDuration(500, -10)).toBe(REVEAL_MS);
  });

  it("drains a paced burst exactly over its own duration", () => {
    const duration = revealDuration(240, 3_000);
    expect(revealedLength(0, 240, duration / 2, duration)).toBe(120);
    expect(revealedLength(0, 240, duration, duration)).toBe(240);
  });
});

describe("revealStart", () => {
  it("continues from the revealed prefix while text extends", () => {
    expect(revealStart("Hello", 3, "Hello, world", true)).toBe(3);
  });

  it("snaps to the full text when the text was replaced", () => {
    expect(revealStart("Hello", 5, "Goodbye", true)).toBe(7);
  });

  it("snaps to the full text once the message is no longer streaming", () => {
    expect(revealStart("Hello", 2, "Hello there", false)).toBe(11);
  });
});

describe("stableDictationPrefix", () => {
  it("preserves all already-shown characters on pure extension", () => {
    expect(stableDictationPrefix("Hello", "Hello world")).toBe(5);
    expect(stableDictationPrefix("Hello wor", "Hello world")).toBe(9);
    expect(stableDictationPrefix("", "Hello")).toBe(0);
  });

  it("snaps mid-word rewrites back to the preceding word boundary", () => {
    expect(stableDictationPrefix("Hello war", "Hello world")).toBe(6);
    expect(stableDictationPrefix("Hello world", "Hello there")).toBe(6);
    expect(stableDictationPrefix("cat", "car")).toBe(0);
  });

  it("handles word-boundary and mid-word shortenings cleanly", () => {
    expect(stableDictationPrefix("Hello world", "Hello")).toBe(5);
    expect(stableDictationPrefix("Hello world", "Hello wor")).toBe(6);
  });

  it("never splits surrogate pairs", () => {
    expect(stableDictationPrefix("Hi 😀", "Hi 😃")).toBe(3);
    expect(stableDictationPrefix("😀a", "😃b")).toBe(0);
    expect(stableDictationPrefix("Hi 😀", "Hi 😀 there")).toBe("Hi 😀".length);
  });
});

describe("dictationRevealStart", () => {
  it("continues smoothly from the revealed prefix on extension", () => {
    expect(dictationRevealStart("Hello", 5, "Hello world", true)).toEqual({
      stable: 5,
      from: 5,
      rewritten: false,
    });
  });

  it("keeps the stable prefix untouched on tail rewrite and reveals only extra length", () => {
    expect(dictationRevealStart("Hello war", 9, "Hello world today", true)).toEqual({
      stable: 6,
      from: 9,
      rewritten: true,
    });
    expect(dictationRevealStart("Hello world", 11, "Hello", true)).toEqual({
      stable: 5,
      from: 5,
      rewritten: true,
    });
  });

  it("snaps to the full text immediately when dictation stops", () => {
    expect(dictationRevealStart("Hello", 3, "Hello world", false)).toEqual({
      stable: 11,
      from: 11,
      rewritten: false,
    });
  });
});
