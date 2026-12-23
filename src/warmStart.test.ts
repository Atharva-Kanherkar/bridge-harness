// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { asksBeforeWarmStart, mayWarmStart } from "./warmStart";

// testing/perf-acp-opt-in-prewarm.md E2, as the app applies it to a draft.
describe("which drafts may start early", () => {
  it("warms Claude, Codex and OpenCode with no choice and never a built-in that has no warm start", () => {
    for (const harness of ["claude", "codex", "opencode"]) {
      expect(asksBeforeWarmStart(harness), harness).toBe(false);
      expect(mayWarmStart(harness, undefined), harness).toBe(true);
    }
    for (const builtIn of ["cursor", "grok", "pi"]) {
      expect(asksBeforeWarmStart(builtIn), builtIn).toBe(false);
      expect(mayWarmStart(builtIn, { [builtIn]: true }), builtIn).toBe(false);
    }
  });

  it("warms a registry ACP agent only once the person turned it on", () => {
    expect(asksBeforeWarmStart("antigravity-acp")).toBe(true);
    expect(mayWarmStart("antigravity-acp", undefined), "choices not read yet").toBe(false);
    expect(mayWarmStart("antigravity-acp", {}), "never asked").toBe(false);
    expect(mayWarmStart("antigravity-acp", { "antigravity-acp": false }), "said no").toBe(false);
    expect(mayWarmStart("antigravity-acp", { "antigravity-acp": true })).toBe(true);
    expect(mayWarmStart("gemini", { "antigravity-acp": true }), "one agent's choice is its own").toBe(false);
  });
});
