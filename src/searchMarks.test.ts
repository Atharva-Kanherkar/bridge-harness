import { describe, expect, it } from "vitest";
import { markTerms, queryTerms } from "./searchMarks";

const marked = (text: string, terms: string[]) => markTerms(text, terms).filter(segment => segment.marked).map(segment => segment.text);

describe("markTerms", () => {
  it("marks every literal match, whatever its case", () => {
    expect(markTerms("Keep the Rollback window; rollback fast", ["rollback"])).toEqual([
      { text: "Keep the ", marked: false },
      { text: "Rollback", marked: true },
      { text: " window; ", marked: false },
      { text: "rollback", marked: true },
      { text: " fast", marked: false },
    ]);
  });

  it("reads a term as text, never as a pattern", () => {
    expect(marked("a (b) c.d a+b", ["(b)", "c.d", "a+b"])).toEqual(["(b)", "c.d", "a+b"]);
    expect(marked("abc", [".*"])).toEqual([]);
  });

  it("prefers the longer term where two overlap", () => {
    expect(marked("models and model", ["model", "models"])).toEqual(["models", "model"]);
  });

  it("returns the text untouched without terms, and nothing for empty text", () => {
    expect(markTerms("plain", [])).toEqual([{ text: "plain", marked: false }]);
    expect(markTerms("plain", ["  "])).toEqual([{ text: "plain", marked: false }]);
    expect(markTerms("", ["x"])).toEqual([]);
  });
});

describe("queryTerms", () => {
  it("splits typed words on whitespace", () => {
    expect(queryTerms("  launch   notes ")).toEqual(["launch", "notes"]);
    expect(queryTerms("   ")).toEqual([]);
  });
});
