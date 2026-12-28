import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// This repo does not mount the whole App in a test, so the rule is read from the source.
const APP = readFileSync(join(__dirname, "App.tsx"), "utf8");

describe("hidden runs stay off every surface", () => {
  it("filters state.sessions once, and nothing downstream reads the raw list", () => {
    // Found in review: the previous version of this test string-matched
    // `!isHiddenSession(s)` anywhere in the file and never checked which props got the
    // filtered list — so Agent Fleet was handed `state.sessions` while the comment
    // above claimed otherwise. Checking the props is the assertion that has teeth.
    expect(APP).toContain("const visibleSessions = useMemo(() => state.sessions.filter(s => !isHiddenSession(s))");
    // Every session-list prop must come from the filtered list. `state.sessions` may
    // appear only where it is being filtered.
    const rawUses = [...APP.matchAll(/sessions=\{state\.sessions\}/g)];
    expect(rawUses).toHaveLength(0);
  });
});
