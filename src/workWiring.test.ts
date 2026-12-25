import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// How Work is wired into the app shell.
//
// This repo does not mount the whole App in a test — it needs a Tauri host — so the
// two rules a person depends on are read from the source instead.

const APP = readFileSync(join(__dirname, "App.tsx"), "utf8");

/** One `useCallback` body from App.tsx, ending at its dependency array.
 *
 * Bounded precisely rather than by a blank line: an over-wide slice would pick up
 * the next declaration and make these assertions pass or fail for the wrong reason. */
function declaration(name: string): string {
  const start = APP.indexOf(name);
  expect(start, `${name} is declared in App.tsx`).toBeGreaterThan(-1);
  const rest = APP.slice(start);
  const end = rest.indexOf("\n  }, [");
  expect(end, `${name} is a useCallback closed by a dependency array`).toBeGreaterThan(-1);
  return rest.slice(0, end);
}

describe("opening Work starts nothing", () => {
  it("navigates for a decision and calls only for Bridge's own work", () => {
    // A board button must never answer an approval on the user's behalf; it takes
    // them to where the decision is made. A fast-forward and a re-measure are
    // Bridge's own work and do call.
    const run = declaration("const runWorkAction");
    const [navigation, work] = [
      run.slice(run.indexOf("reviewCompletionCheck"), run.indexOf("refreshWorkspaceBase")),
      run.slice(run.indexOf('case "refreshWorkspaceBase"')),
    ];
    expect(navigation).toContain("openSession");
    expect(navigation).not.toContain("bridgeApi.");
    expect(work).toContain("bridgeApi.refreshWorkspaceBase");
    expect(work).toContain("bridgeApi.workspaceBaseDivergence");
  });
});

describe("briefing runs are hidden from every surface", () => {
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
