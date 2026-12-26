import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { resetMockArtifactStorage } from "../../artifactStorageMock";
import { blockErrorOf, bridgeStorage } from "./bridgeStorage";
import { BlockError } from "./rpc";

afterEach(() => {
  vi.restoreAllMocks();
  resetMockArtifactStorage();
});

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(BlockError);
  return error as BlockError;
};

describe("bridgeStorage", () => {
  it("keeps state per page, block and scope with the room's revisions", async () => {
    const calc = bridgeStorage("pg_1", "calc");
    expect(await calc.get("shared", "count")).toEqual({ value: null, rev: 0 });
    expect(await calc.set("shared", "count", "1", 0)).toEqual({ rev: 1 });
    expect(await calc.set("shared", "count", "2", null)).toEqual({ rev: 2 });
    expect(await calc.get("shared", "count")).toEqual({ value: "2", rev: 2 });
    expect(await calc.get("personal", "count")).toEqual({ value: null, rev: 0 });
    expect(await bridgeStorage("pg_1", "board").get("shared", "count")).toEqual({ value: null, rev: 0 });
    expect(await bridgeStorage("pg_2", "calc").get("shared", "count")).toEqual({ value: null, rev: 0 });
    const stale = await failure(calc.set("shared", "count", "3", 1));
    expect([stale.code, stale.extra]).toEqual(["storage_conflict", { currentRev: 2, currentValue: "2" }]);
    for (const key of ["b", "a", "c"]) await calc.set("personal", key, key, null);
    expect(await calc.list("personal", { prefix: "", cursor: null, limit: 2 })).toEqual({ items: [{ key: "a", value: "a", rev: 1 }, { key: "b", value: "b", rev: 1 }], cursor: "b" });
    expect(await calc.delete("personal", "a", 1)).toEqual({ deleted: true });
  });

  it("sends the protocol's params and leaves ifRev out when the block gave none", async () => {
    const set = vi.spyOn(bridgeApi, "setArtifactStorage").mockResolvedValue({ rev: 1 });
    const list = vi.spyOn(bridgeApi, "listArtifactStorage").mockResolvedValue({ items: [] });
    await bridgeStorage("pg_1", "calc").set("personal", "k", "v", null);
    expect(set).toHaveBeenCalledWith({ pageId: "pg_1", blockId: "calc", scope: "personal", key: "k", value: "v" });
    expect(await bridgeStorage("pg_1", "calc").list("shared", { prefix: "", cursor: null, limit: 100 })).toEqual({ items: [], cursor: null });
    expect(list).toHaveBeenCalledWith({ pageId: "pg_1", blockId: "calc", scope: "shared", prefix: null, cursor: null, limit: 100 });
  });

  it("turns the core's typed refusals into the codes a block sees on the web", () => {
    const of = (data: unknown, message = "m") => blockErrorOf({ code: 3100, kind: "x", message, data });
    expect([of({ kind: "quota_exceeded", resource: "personal_bytes", limit: 1, used: 1 }).code, of({ kind: "quota_exceeded", resource: "storage_keys", limit: 1, used: 1 }).extra.resource]).toEqual(["quota_exceeded", "storage_keys"]);
    expect(of({ kind: "policy_refused", reason: "storage_write_refused" }).code).toBe("storage_write_refused");
    expect(of({ kind: "policy_refused", reason: "policy_artifacts_off" }).code).toBe("failed");
    expect(of({ kind: "not_available" }).code).toBe("storage_unavailable");
    expect(of(null, "Sign in to Bridge to use this block.")).toMatchObject({ code: "failed", message: "Sign in to Bridge to use this block." });
    expect(blockErrorOf(new Error("boom")).code).toBe("failed");
  });
});
