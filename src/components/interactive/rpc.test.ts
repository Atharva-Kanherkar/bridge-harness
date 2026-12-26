import { describe, expect, it, vi } from "vitest";
import { answer, BlockError, LIMITS, safeFilename, type BlockStorage, type HostHooks } from "./rpc";

type Mocked<T> = { [K in keyof T]: ReturnType<typeof vi.fn> };
function hooks(overrides: Partial<HostHooks> = {}): Omit<HostHooks, "storage" | "resize" | "offerDownload"> & Mocked<Pick<HostHooks, "resize" | "offerDownload">> & { storage: Mocked<BlockStorage> } {
  const storage = {
    get: vi.fn(async () => ({ value: "v", rev: 2 })),
    set: vi.fn(async () => ({ rev: 3 })),
    delete: vi.fn(async () => ({ deleted: true })),
    list: vi.fn(async () => ({ items: [], cursor: null })),
  };
  return { storage, offerDownload: vi.fn(async () => true), focused: () => true, copy: vi.fn(async () => true), resize: vi.fn(), ...overrides } as never;
}

const call = (method: string, params: Record<string, unknown> = {}) => ({ bridge: 1, id: 7, method, params });

describe("answer", () => {
  it("ignores anything that is not a request, and needs no reply for id 0", async () => {
    const host = hooks();
    for (const message of [null, "x", { id: 1, method: "storage.get" }, { bridge: 1, id: "1", method: "storage.get" }, { bridge: 1, id: -1, method: "storage.get" }, { bridge: 1, id: 0, method: "storage.get", params: { scope: "personal", key: "k" } }]) {
      expect(await answer(message, host)).toBeNull();
    }
    expect(host.storage.get).not.toHaveBeenCalled();
  });

  it("routes each storage method with its checked arguments", async () => {
    const host = hooks();
    expect(await answer(call("storage.get", { scope: "personal", key: "k" }), host)).toEqual({ bridge: 1, id: 7, result: { value: "v", rev: 2 } });
    expect(await answer(call("storage.set", { scope: "personal", key: "k", value: "x", ifRev: 0 }), host)).toEqual({ bridge: 1, id: 7, result: { rev: 3 } });
    expect(host.storage.set).toHaveBeenCalledWith("personal", "k", "x", 0);
    await answer(call("storage.delete", { scope: "shared", key: "k" }), host);
    expect(host.storage.delete).toHaveBeenCalledWith("shared", "k", null);
    await answer(call("storage.list", { scope: "shared" }), host);
    expect(host.storage.list).toHaveBeenCalledWith("shared", { prefix: "", cursor: null, limit: 100 });
    await answer(call("storage.list", { scope: "personal", prefix: "a", cursor: "a1", limit: 5 }), host);
    expect(host.storage.list).toHaveBeenLastCalledWith("personal", { prefix: "a", cursor: "a1", limit: 5 });
  });

  it("refuses bad shapes with bad_request and never reaches the store", async () => {
    const host = hooks();
    const bad = [
      call("storage.get", { scope: "everyone", key: "k" }),
      call("storage.get", { scope: "personal", key: "" }),
      call("storage.get", { scope: "personal", key: "é".repeat(129) }),
      call("storage.set", { scope: "personal", key: "k", value: 1 }),
      call("storage.set", { scope: "personal", key: "k", value: "x".repeat(LIMITS.valueBytes + 1) }),
      call("storage.set", { scope: "personal", key: "k", value: "x", ifRev: -1 }),
      call("storage.set", { scope: "personal", key: "k", value: "x", ifRev: 1.5 }),
      call("storage.list", { scope: "personal", limit: 101 }),
      call("storage.list", { scope: "personal", limit: 0 }),
      call("storage.list", { scope: "personal", prefix: 3 }),
    ];
    for (const message of bad) expect((await answer(message, host))?.error?.code, JSON.stringify(message.params)).toBe("bad_request");
    expect(host.storage.get).not.toHaveBeenCalled();
    expect(host.storage.set).not.toHaveBeenCalled();
    expect(host.storage.list).not.toHaveBeenCalled();
  });

  it("takes a 256 KiB value and a 256-byte key", async () => {
    const host = hooks();
    const reply = await answer(call("storage.set", { scope: "personal", key: "k".repeat(256), value: "x".repeat(LIMITS.valueBytes) }), host);
    expect(reply?.result).toEqual({ rev: 3 });
  });

  it("asks before a shared write and answers declined when the reader says no", async () => {
    const confirmShared = vi.fn(async () => false);
    const host = hooks({ confirmShared });
    expect((await answer(call("storage.set", { scope: "shared", key: "k", value: "x" }), host))?.error).toMatchObject({ code: "declined" });
    expect((await answer(call("storage.delete", { scope: "shared", key: "k" }), host))?.error).toMatchObject({ code: "declined" });
    expect(host.storage.set).not.toHaveBeenCalled();
    expect(host.storage.delete).not.toHaveBeenCalled();
    await answer(call("storage.set", { scope: "personal", key: "k", value: "x" }), host);
    expect(confirmShared).toHaveBeenCalledTimes(2);
  });

  it("passes a store's refusal through with its fields", async () => {
    const host = hooks();
    host.storage.set.mockRejectedValueOnce(new BlockError("storage_conflict", "changed", { currentRev: 4, currentValue: "y" }));
    expect((await answer(call("storage.set", { scope: "personal", key: "k", value: "x", ifRev: 1 }), host))?.error).toEqual({ code: "storage_conflict", message: "changed", currentRev: 4, currentValue: "y" });
    host.storage.get.mockRejectedValueOnce(new Error("secret detail"));
    expect((await answer(call("storage.get", { scope: "personal", key: "k" }), host))?.error).toEqual({ code: "failed", message: "The page could not do that" });
  });

  it("answers unknown_method", async () => {
    expect((await answer(call("host.fetch"), hooks()))?.error?.code).toBe("unknown_method");
  });

  it("clamps resize to 48..1200 and sends no reply", async () => {
    const host = hooks();
    expect(await answer({ bridge: 1, id: 0, method: "host.resize", params: { height: 5000 } }, host)).toBeNull();
    await answer({ bridge: 1, id: 0, method: "host.resize", params: { height: 3 } }, host);
    await answer({ bridge: 1, id: 0, method: "host.resize", params: { height: 200.2 } }, host);
    await answer({ bridge: 1, id: 0, method: "host.resize", params: { height: "200" } }, host);
    expect(host.resize.mock.calls).toEqual([[1200], [48], [201]]);
  });

  it("offers a download with a safe name and refuses one over 10 MB", async () => {
    const host = hooks();
    expect(await answer(call("host.requestDownload", { filename: "../a/b.csv", mime: "text/csv", dataBase64: btoa("a,b") }), host)).toEqual({ bridge: 1, id: 7, result: { saved: true } });
    expect(host.offerDownload).toHaveBeenCalledWith({ filename: "_a_b.csv", mime: "text/csv", bytes: new TextEncoder().encode("a,b") });
    await answer(call("host.requestDownload", { filename: "x", mime: "text/html; evil", dataBase64: "" }), host);
    expect(host.offerDownload).toHaveBeenLastCalledWith(expect.objectContaining({ mime: "application/octet-stream" }));
    const big = "A".repeat(Math.ceil((LIMITS.downloadBytes + 8) / 3) * 4);
    expect((await answer(call("host.requestDownload", { filename: "x", mime: "text/plain", dataBase64: big }), host))?.error).toMatchObject({ code: "too_large", limit: LIMITS.downloadBytes });
    expect((await answer(call("host.requestDownload", { filename: "x", dataBase64: "not base64!" }), host))?.error?.code).toBe("bad_request");
    expect(host.offerDownload).toHaveBeenCalledTimes(2);
  });

  it("names files the reader's system can save", () => {
    expect(safeFilename("report.csv")).toBe("report.csv");
    expect(safeFilename("..\\..\\etc/passwd")).toBe("_.._etc_passwd");
    expect(safeFilename("a\u0000b\nc")).toBe("a_b_c");
    expect(() => safeFilename("...")).toThrow(BlockError);
    expect(safeFilename("x".repeat(300))).toHaveLength(200);
  });

  it("hands a block's error on as one bounded line of plain text, with no reply", async () => {
    const problem = vi.fn();
    const host = hooks({ problem });
    const report = (message: unknown) => answer({ bridge: 1, id: 0, method: "host.error", params: { message } }, host);
    expect(await report("TypeError:\n\u0000 x\u202e is null ")).toBeNull();
    await report("y".repeat(5000));
    await report(`${"z".repeat(LIMITS.problemChars - 1)}\u{1F600}`);
    for (const nothing of ["", " \n", 7, null, undefined]) await report(nothing);
    expect(problem.mock.calls).toEqual([["TypeError: x is null"], ["y".repeat(LIMITS.problemChars)], ["z".repeat(LIMITS.problemChars - 1)]]);
  });

  it("copies up to 100 KB of text, only while the reader is in the block", async () => {
    const copy = vi.fn(async () => true);
    const host = hooks({ copy });
    expect((await answer(call("host.copy", { text: "x".repeat(LIMITS.copyBytes) }), host))?.result).toEqual({ copied: true });
    expect((await answer(call("host.copy", { text: "é".repeat(LIMITS.copyBytes / 2 + 1) }), host))?.error).toMatchObject({ code: "too_large", limit: LIMITS.copyBytes });
    for (const text of ["", 7, undefined]) expect((await answer(call("host.copy", { text }), host))?.error?.code).toBe("bad_request");
    expect((await answer(call("host.copy", { text: "x" }), hooks({ copy, focused: () => false })))?.error?.code).toBe("not_focused");
    expect(copy).toHaveBeenCalledTimes(1);
  });
});
