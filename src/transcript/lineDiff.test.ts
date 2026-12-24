import { describe, expect, it } from "vitest";
import { acpFileDiffs, lineDiff } from "./lineDiff";

const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);
const file = (content: string[]) => `${content.join("\n")}\n`;

describe("lineDiff", () => {
  it("shows only the changed line, with context and its real position", () => {
    const before = lines(20);
    const after = before.map((line, index) => index === 9 ? "changed" : line);
    expect(lineDiff("a.txt", file(before), file(after))).toEqual({
      additions: 1,
      deletions: 1,
      patch: [
        "--- a/a.txt", "+++ b/a.txt", "@@ -7,7 +7,7 @@",
        " line 7", " line 8", " line 9", "-line 10", "+changed", " line 11", " line 12", " line 13",
      ].join("\n"),
    });
  });

  it("splits distant changes into hunks and keeps the lines between them", () => {
    const before = lines(40);
    const after = [...before.slice(0, 4), "inserted", ...before.slice(4, 34), ...before.slice(35)];
    const diff = lineDiff("a.txt", file(before), file(after))!;
    expect(diff.patch.match(/^@@.*$/gm)).toEqual(["@@ -2,6 +2,7 @@", "@@ -32,7 +33,6 @@"]);
    expect([diff.additions, diff.deletions]).toEqual([1, 1]);
  });

  it("reads a missing old text as a created file", () => {
    expect(lineDiff("b.txt", undefined, "hello\n")!.patch).toBe("--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1,1 @@\n+hello");
  });

  it("has nothing to show for text that did not change", () => {
    expect(lineDiff("a.txt", "same\n", "same\n")).toBeUndefined();
  });

  it("falls back to replacing the changed region of a rewritten file", () => {
    const diff = lineDiff("a.txt", file(["top", ...lines(5000, "old")]), file(["top", ...lines(5000, "new")]))!;
    expect([diff.additions, diff.deletions]).toEqual([5000, 5000]);
    expect(diff.patch).toContain("\n top\n-old 1\n");
  });
});

describe("acpFileDiffs", () => {
  it("reads one block once", () => {
    const data = { content: [{ type: "diff", path: "a", oldText: "a", newText: "b" }] };
    expect(acpFileDiffs(data)[0]).toBe(acpFileDiffs({ ...data })[0]);
  });
});
