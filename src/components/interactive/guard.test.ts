import { describe, expect, it } from "vitest";
import { blockGuard, pauseReason } from "./guard";

function memory(): Storage {
  const store = new Map<string, string>();
  return { getItem: key => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value), removeItem: key => void store.delete(key) } as Storage;
}

const marker = (local: Storage, key: string) => local.getItem(`bridge:block-running:${key}`);

describe("block guard (A15)", () => {
  it("keeps a running marker and an okay per content key", () => {
    const local = memory();
    const one = blockGuard("a", local);
    const two = blockGuard("b", local);
    expect(pauseReason(one, false)).toBeNull();
    const run = one.start();
    expect(marker(local, "a")).toBe("1");
    // Its own marker while it runs in this window is not a freeze.
    expect(pauseReason(blockGuard("a", local), false)).toBeNull();
    expect(pauseReason(two, false)).toBeNull();
    run.stopped();
    expect(marker(local, "a")).toBeNull();
    expect(pauseReason(one, true)).toBe("outside");
    one.okay();
    expect(pauseReason(one, true)).toBeNull();
    expect(pauseReason(two, true)).toBe("outside");
  });

  it("reads a marker left by an earlier launch as a freeze", () => {
    const local = memory();
    local.setItem("bridge:block-running:c", "1");
    const left = blockGuard("c", local);
    expect(pauseReason(left, false)).toBe("froze");
    // A freeze wins over an okay: the reader runs it again knowingly.
    left.okay();
    expect(pauseReason(left, true)).toBe("froze");
    left.clearRunning();
    expect(pauseReason(left, true)).toBeNull();
  });

  it("keeps the marker until every live copy has answered or stopped", () => {
    const local = memory();
    const first = blockGuard("d", local).start();
    const second = blockGuard("d", local).start();
    first.answered();
    // The second copy has not answered: if it freezes, the marker must be there.
    expect(marker(local, "d")).toBe("1");
    first.answered();
    first.stopped();
    first.stopped();
    expect(marker(local, "d")).toBe("1");
    second.answered();
    expect(marker(local, "d")).toBeNull();
    // A copy that answered and is still mounted keeps the key live.
    expect(pauseReason(blockGuard("d", local), false)).toBeNull();
    second.stopped();
  });

  it("never wipes a freeze marker for a stop without a start, and keeps counts per storage", () => {
    const local = memory();
    local.setItem("bridge:block-running:e", "1");
    const other = memory();
    const elsewhere = blockGuard("e", other).start();
    expect(pauseReason(blockGuard("e", local), false)).toBe("froze");
    elsewhere.stopped();
    elsewhere.stopped();
    expect(marker(local, "e")).toBe("1");
    expect(pauseReason(blockGuard("e", local), false)).toBe("froze");
  });

  it("reads failing storage as no marker and not okayed", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("denied"); } } as unknown as Storage;
    const guard = blockGuard("a", broken);
    expect(() => { const run = guard.start(); run.answered(); run.stopped(); guard.okay(); }).not.toThrow();
    expect(pauseReason(guard, false)).toBeNull();
    expect(pauseReason(guard, true)).toBe("outside");
    expect(pauseReason(blockGuard("a", null), false)).toBeNull();
    expect(() => blockGuard("a", null).start().stopped()).not.toThrow();
  });
});
