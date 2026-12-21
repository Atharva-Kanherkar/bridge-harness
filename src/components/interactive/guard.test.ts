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
    expect(pauseReason(one, false)).toBe("froze");
    expect(pauseReason(two, false)).toBeNull();
    one.clearRunning();
    expect(pauseReason(one, true)).toBe("outside");
    one.okay();
    expect(pauseReason(one, true)).toBeNull();
    expect(pauseReason(two, true)).toBe("outside");
    // A freeze wins over an okay: the reader runs it again knowingly.
    one.markRunning();
    expect(pauseReason(one, true)).toBe("froze");
  });

  it("reads failing storage as no marker and not okayed", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("denied"); } } as unknown as Storage;
    const guard = blockGuard("html:1:a", broken);
    expect(() => { guard.markRunning(); guard.clearRunning(); guard.okay(); }).not.toThrow();
    expect(pauseReason(guard, false)).toBeNull();
    expect(pauseReason(guard, true)).toBe("outside");
    expect(pauseReason(blockGuard("html:1:a", null), false)).toBeNull();
  });
});
