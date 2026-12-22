import { describe, expect, it } from "vitest";
import { decideForestPoll, EMPTY_FOREST_KEYS, SAFETY_NET_POLL_INTERVAL } from "./forestPoll";

describe("decideForestPoll", () => {
  it("skips reads when the digest pair is unchanged before the 10th poll", () => {
    const keys = { digest: "s1:w1", historyDigest: "s1" };
    for (let polls = 0; polls < SAFETY_NET_POLL_INTERVAL - 1; polls += 1) {
      expect(decideForestPoll(keys, { digest: "s1:w1", historyDigest: "s1" }, polls)).toBe("none");
    }
  });

  it("reads details only on the 10th unchanged poll as a Git safety net", () => {
    const keys = { digest: "s1:w1", historyDigest: "s1" };
    expect(decideForestPoll(keys, { digest: "s1:w1", historyDigest: "s1" }, SAFETY_NET_POLL_INTERVAL - 1)).toBe("details");
    expect(decideForestPoll({ digest: "s1:w1" }, { digest: "s1:w1" }, SAFETY_NET_POLL_INTERVAL - 1)).toBe("details");
  });

  it("reads both when historyDigest moved", () => {
    const keys = { digest: "s1:w1", historyDigest: "s1" };
    expect(decideForestPoll(keys, { digest: "s2:w1", historyDigest: "s2" }, 0)).toBe("both");
    // Even if only historyDigest moved defensively.
    expect(decideForestPoll(keys, { digest: "s1:w1", historyDigest: "s2" }, 0)).toBe("both");
  });

  it("reads details only when only the workspace half of digest moved", () => {
    const keys = { digest: "s1:w1", historyDigest: "s1" };
    expect(decideForestPoll(keys, { digest: "s1:w2", historyDigest: "s1" }, 0)).toBe("details");
  });

  it("reads both when historyDigest is absent (older daemon) and digest moved", () => {
    expect(decideForestPoll({ digest: "s1:w1" }, { digest: "s1:w2" }, 0)).toBe("both");
    // Also when the cached key had no historyDigest yet.
    expect(decideForestPoll({ digest: "s1:w1" }, { digest: "s1:w2", historyDigest: "s1" }, 0)).toBe("both");
    // And when the daemon stopped sending historyDigest.
    expect(decideForestPoll({ digest: "s1:w1", historyDigest: "s1" }, { digest: "s1:w2" }, 0)).toBe("both");
  });

  it("reads only the details of a chat warmed before it was opened, while its history holds", () => {
    const warmed = { digest: "", historyDigest: "s1" };
    expect(decideForestPoll(warmed, { digest: "s1:w1", historyDigest: "s1" }, 0)).toBe("details");
    expect(decideForestPoll(warmed, { digest: "s2:w1", historyDigest: "s2" }, 0)).toBe("both");
    expect(decideForestPoll(warmed, { digest: "s1:w1" }, 0)).toBe("both");
    expect(decideForestPoll(warmed, undefined, 0)).toBe("both");
  });

  it("reads both when the digest read failed or no trusted key is held yet", () => {
    expect(decideForestPoll({ digest: "s1:w1", historyDigest: "s1" }, undefined, 0)).toBe("both");
    expect(decideForestPoll(EMPTY_FOREST_KEYS, { digest: "s1:w1", historyDigest: "s1" }, 0)).toBe("both");
  });
});
