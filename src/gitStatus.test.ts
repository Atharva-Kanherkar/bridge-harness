import { describe, expect, it } from "vitest";
import type { SourceControlEntry } from "./types";
import { dominantStatus, ignoredMatcher, refLabel, statusByFolder, statusByPath, summarize, uncommittedSections } from "./gitStatus";

const entry = (path: string, area: SourceControlEntry["area"], status: SourceControlEntry["status"], additions: number | null = 1, deletions: number | null = 0): SourceControlEntry =>
  ({ path, previousPath: null, area, status, additions, deletions, binary: false });

describe("gitStatus", () => {
  it("picks the loudest status", () => {
    expect(dominantStatus(["renamed", "modified", "added"])).toBe("modified");
    expect(dominantStatus(["added", "conflicted"])).toBe("conflicted");
    expect(dominantStatus([])).toBeUndefined();
  });

  it("maps paths to status from uncommitted rows only", () => {
    const map = statusByPath([entry("a.ts", "staged", "added"), entry("a.ts", "unstaged", "modified"), entry("b.ts", "committed", "modified")]);
    expect(map.get("a.ts")).toBe("modified");
    expect(map.has("b.ts")).toBe(false);
  });

  it("tints every ancestor folder, except for deletions", () => {
    const map = statusByFolder([entry("src/ui/a.ts", "untracked", "untracked"), entry("src/b.ts", "unstaged", "modified"), entry("lib/gone.ts", "unstaged", "deleted")]);
    expect(map.get("src")).toBe("modified");
    expect(map.get("src/ui")).toBe("untracked");
    expect(map.has("lib")).toBe(false);
  });

  it("matches ignored files by name and anything under an ignored folder", () => {
    const ignored = ignoredMatcher(["dist/", ".env"]);
    expect(ignored(".env")).toBe(true);
    expect(ignored("dist", true)).toBe(true);
    expect(ignored("dist/app.js")).toBe(true);
    expect(ignored("distance.ts")).toBe(false);
    expect(ignored(".env", true)).toBe(false);
  });

  it("sections conflicts, staged and changes in that order", () => {
    const sections = uncommittedSections([entry("z.ts", "untracked", "untracked"), entry("a.ts", "unstaged", "modified"), entry("s.ts", "staged", "added"), entry("c.ts", "unstaged", "conflicted")]);
    expect(sections.map(section => section.id)).toEqual(["conflicts", "staged", "changes"]);
    expect(sections[2].entries.map(item => item.path)).toEqual(["a.ts", "z.ts"]);
    expect(uncommittedSections([]).map(section => section.id)).toEqual(["changes"]);
  });

  it("sums distinct paths and refuses a partial line total", () => {
    expect(summarize([entry("a", "staged", "modified", 2, 1), entry("a", "unstaged", "modified", 3, 0)])).toEqual({ files: 1, additions: 5, deletions: 1, known: true });
    expect(summarize([entry("a", "staged", "modified"), entry("b", "untracked", "untracked", null, null)]).known).toBe(false);
  });

  it("drops ref namespaces", () => {
    expect(refLabel("refs/remotes/origin/main")).toBe("origin/main");
    expect(refLabel("origin/main")).toBe("origin/main");
  });
});
