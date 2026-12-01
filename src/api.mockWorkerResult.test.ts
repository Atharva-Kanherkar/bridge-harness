// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { bridgeApi } from "./api";

describe("mock worker panes", () => {
  it("gives an opened finished worker its own reported result, so its pane can show the card", async () => {
    const forest = await bridgeApi.sessionForest("session-2w3");
    const own = forest.workerRuntimes.find(runtime => runtime.sessionId === "session-2w3");
    expect(own?.resultStatus).toBe("reported");
    expect(own?.lastResult).toMatchObject({ status: "completed", suggestedNextAction: "finish" });
    expect(own?.lastResult).toMatchObject({ filesChanged: [expect.any(String), expect.any(String), expect.any(String)], tests: [expect.anything(), expect.anything(), expect.anything()] });
  });
});
