import { describe, expect, it } from "vitest";
import { DEFAULT_CARET, isCaretPreference, readCaret, readStoredCaret, sameCaret, writeCaret, CARET_STORAGE_KEY } from "./caretSettings";

class MemoryStorage {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
}

describe("caret settings", () => {
  it("defaults to a 2px blinking line in the text color", () => {
    const storage = new MemoryStorage();
    expect(readStoredCaret(storage)).toBeNull();
    expect(readCaret(storage)).toEqual({ style: "line", blinking: "blink", motion: "off", width: 2, color: "text" });
  });

  it("round-trips a complete caret and ignores anything the core would refuse", () => {
    const storage = new MemoryStorage();
    const caret = { style: "thinUnderline", blinking: "smooth", motion: "on", width: 4, color: "accent" } as const;
    writeCaret(caret, storage);
    expect(readCaret(storage)).toEqual(caret);
    for (const bad of [
      "not json",
      JSON.stringify({ ...caret, width: 0 }),
      JSON.stringify({ ...caret, width: 5 }),
      JSON.stringify({ ...caret, width: 1.5 }),
      JSON.stringify({ ...caret, style: "bar" }),
      JSON.stringify({ ...caret, extra: true }),
      JSON.stringify({ style: "line" }),
      JSON.stringify([caret]),
    ]) {
      storage.setItem(CARET_STORAGE_KEY, bad);
      expect(readCaret(storage)).toEqual(DEFAULT_CARET);
    }
    expect(isCaretPreference(null)).toBe(false);
  });

  it("compares carets by their parts", () => {
    expect(sameCaret(DEFAULT_CARET, { ...DEFAULT_CARET })).toBe(true);
    expect(sameCaret(DEFAULT_CARET, { ...DEFAULT_CARET, width: 3 })).toBe(false);
    expect(sameCaret(undefined, undefined)).toBe(true);
    expect(sameCaret(DEFAULT_CARET, null)).toBe(false);
  });
});
