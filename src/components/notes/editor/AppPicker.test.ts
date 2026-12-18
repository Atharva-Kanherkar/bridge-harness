import { describe, expect, it } from "vitest";
import { blockIdFor } from "../../../artifactBundle";
import { newAppBlockId } from "./AppPicker";

describe("a new app block's id", () => {
  it("is always one the page keeps as written, whatever the app is called", () => {
    const first = () => 0;
    for (const [appId, expected] of [
      ["triage", "triage-aaaa"],
      ["app-triage", "triage-aaaa"],
      ["app-html-x", "x-aaaa"],
      ["html-app-html", "block-aaaa"],
      ["app", "block-aaaa"],
      ["application", "application-aaaa"],
    ] as const) {
      const id = newAppBlockId(appId, first);
      expect(id, appId).toBe(expected);
      // An id the page would replace with a positional one would move its state.
      expect(blockIdFor("app", `app id=${id}`, 1, new Set()), appId).toBe(id);
    }
  });
});
