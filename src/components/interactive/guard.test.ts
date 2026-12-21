import { describe, expect, it } from "vitest";
import { blockGuard, pauseReason } from "./guard";

function memory(): Storage {
  const store = new Map<string, string>();
  return { getItem: key => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value), removeItem: key => void store.delete(key) } as Storage;
}

describe("block guard (A15)", () => {
  it("keeps a running marker and an okay per content key", () => {
    const local = memory();
    const one = blockGuard("html:1:a", local);
    const two = blockGuard("html:1:b", local);
    expect(pauseReason(one, false)).toBeNull();
    one.markRunning();
    expect(local.getItem("bridge:block-running:html:1:a")).toBe("1");
    // Its own marker while it runs in this window is not a freeze.
    expect(pauseReason(blockGuard("html:1:a", local), false)).toBeNull();
    expect(pauseReason(two, false)).toBeNull();
    one.stopped();
    expect(local.getItem("bridge:block-running:html:1:a")).toBeNull();
    expect(pauseReason(one, true)).toBe("outside");
    one.okay();
    expect(pauseReason(one, true)).toBeNull();
    expect(pauseReason(two, true)).toBe("outside");
  });

  it("reads a marker left by an earlier launch as a freeze, and keeps it while another copy runs", () => {
    const local = memory();
    local.setItem("bridge:block-running:html:2:c", "1");
    const left = blockGuard("html:2:c", local);
    expect(pauseReason(left, false)).toBe("froze");
    // A freeze wins over an okay: the reader runs it again knowingly.
    left.okay();
    expect(pauseReason(left, true)).toBe("froze");
    left.clearRunning();
    left.markRunning();
    left.markRunning();
    left.stopped();
    expect(local.getItem("bridge:block-running:html:2:c")).toBe("1");
    left.answered();
    expect(local.getItem("bridge:block-running:html:2:c")).toBeNull();
    left.stopped();
  });

  it("reads failing storage as no marker and not okayed", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("denied"); } } as unknown as Storage;
    const guard = blockGuard("html:1:a", broken);
    expect(() => { guard.markRunning(); guard.answered(); guard.stopped(); guard.okay(); }).not.toThrow();
    expect(pauseReason(guard, false)).toBeNull();
    expect(pauseReason(guard, true)).toBe("outside");
    expect(pauseReason(blockGuard("html:1:a", null), false)).toBeNull();
  });
});
