import { describe, expect, it, vi } from "vitest";
import { BlockError } from "./rpc";
import { apiStorage, LOCAL_BYTES, publicNamespace, publicStorage, sharedConsent } from "./stores";

/** A `Storage` over a Map, as the browser's `localStorage` behaves. */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: key => void map.delete(key),
    clear: () => map.clear(),
  };
}

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(BlockError);
  return error as BlockError;
};

describe("apiStorage", () => {
  const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("calls the page's storage API with the block id", async () => {
    const fetcher = respond(200, { value: "1", rev: 1 });
    const store = apiStorage("art_x", "calc", fetcher as typeof fetch);
    expect(await store.get("personal", "count")).toEqual({ value: "1", rev: 1 });
    expect(fetcher).toHaveBeenLastCalledWith("/api/a/art_x/storage?block_id=calc&scope=personal&key=count", { credentials: "same-origin" });
    await store.set("shared", "count", "2", 1);
    expect(fetcher).toHaveBeenLastCalledWith("/api/a/art_x/storage", expect.objectContaining({ method: "PUT", body: JSON.stringify({ block_id: "calc", scope: "shared", key: "count", value: "2", if_rev: 1 }) }));
    await store.set("shared", "count", "2", null);
    expect(JSON.parse((fetcher.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body as string)).not.toHaveProperty("if_rev");
    await store.delete("personal", "a b", 0);
    expect(fetcher).toHaveBeenLastCalledWith("/api/a/art_x/storage?block_id=calc&scope=personal&key=a+b&if_rev=0", expect.objectContaining({ method: "DELETE" }));
    await store.list("shared", { prefix: "", cursor: "k", limit: 10 });
    expect(fetcher).toHaveBeenLastCalledWith("/api/a/art_x/storage?block_id=calc&scope=shared&cursor=k&limit=10", { credentials: "same-origin" });
  });

  it("turns refusals into what the block sees", async () => {
    const conflict = await refusal(apiStorage("art_x", "b", respond(409, { error: "storage_conflict", current_rev: 3, current_value: "z" }) as typeof fetch).set("personal", "k", "v", 1));
    expect([conflict.code, conflict.extra]).toEqual(["storage_conflict", { currentRev: 3, currentValue: "z" }]);
    const quota = await refusal(apiStorage("art_x", "b", respond(413, { error: "quota_exceeded", resource: "personal_bytes", limit: 1, used: 1 }) as typeof fetch).set("personal", "k", "v", null));
    expect([quota.code, quota.extra]).toEqual(["quota_exceeded", { resource: "personal_bytes", limit: 1, used: 1 }]);
    expect((await refusal(apiStorage("art_x", "b", respond(403, { error: "storage_write_refused" }) as typeof fetch).set("shared", "k", "v", null))).code).toBe("storage_write_refused");
    expect((await refusal(apiStorage("art_x", "b", respond(401, {}) as typeof fetch).get("personal", "k"))).code).toBe("signed_out");
    expect((await refusal(apiStorage("art_x", "b", vi.fn(async () => Promise.reject(new TypeError("down"))) as typeof fetch).get("personal", "k"))).code).toBe("offline");
  });
});

describe("publicStorage", () => {
  it("reads shared from the published snapshot and refuses shared writes without a request", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    const store = publicStorage("ns", "calc", { calc: { count: "4" }, other: { count: "9" } }, memoryStorage());
    expect(await store.get("shared", "count")).toEqual({ value: "4", rev: 1 });
    expect(await store.get("shared", "missing")).toEqual({ value: null, rev: 0 });
    expect(await store.get("shared", "constructor")).toEqual({ value: null, rev: 0 });
    expect(await publicStorage("ns", "toString", { calc: {} }, memoryStorage()).get("shared", "k")).toEqual({ value: null, rev: 0 });
    expect(await store.list("shared", { prefix: "", cursor: null, limit: 100 })).toEqual({ items: [{ key: "count", value: "4", rev: 1 }], cursor: null });
    expect((await refusal(store.set("shared", "count", "5", null))).code).toBe("sign_in_required");
    expect((await refusal(store.delete("shared", "count", null))).code).toBe("sign_in_required");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRestore();
  });

  it("keeps personal in this browser per link and block, with revs", async () => {
    const local = memoryStorage();
    const store = publicStorage("ns", "calc", null, local);
    expect(await store.set("personal", "count", "1", 0)).toEqual({ rev: 1 });
    expect(await store.set("personal", "count", "2", null)).toEqual({ rev: 2 });
    expect(local.getItem("bridge:art:ns:calc:count")).toBe(JSON.stringify({ v: "2", r: 2 }));
    const stale = await refusal(store.set("personal", "count", "3", 1));
    expect([stale.code, stale.extra]).toEqual(["storage_conflict", { currentRev: 2, currentValue: "2" }]);
    expect((await refusal(store.set("personal", "count", "3", 0))).code).toBe("storage_conflict");
    expect(await publicStorage("ns", "board", null, local).get("personal", "count")).toEqual({ value: null, rev: 0 });
    expect(await publicStorage("other", "calc", null, local).get("personal", "count")).toEqual({ value: null, rev: 0 });
    expect(await store.delete("personal", "count", 2)).toEqual({ deleted: true });
    expect(await store.delete("personal", "count", null)).toEqual({ deleted: false });
  });

  it("lists personal keys in order with a prefix and a cursor", async () => {
    const store = publicStorage("ns", "calc", null, memoryStorage());
    for (const key of ["b2", "a1", "b1", "b3"]) await store.set("personal", key, key, null);
    expect(await store.list("personal", { prefix: "b", cursor: null, limit: 2 })).toEqual({ items: [{ key: "b1", value: "b1", rev: 1 }, { key: "b2", value: "b2", rev: 1 }], cursor: "b2" });
    expect(await store.list("personal", { prefix: "b", cursor: "b2", limit: 2 })).toEqual({ items: [{ key: "b3", value: "b3", rev: 1 }], cursor: null });
  });

  it("keeps at most 1 MB per page across its blocks, and shrinking still works", async () => {
    const local = memoryStorage();
    const first = publicStorage("ns", "a", null, local);
    const second = publicStorage("ns", "b", null, local);
    const chunk = "x".repeat(250 * 1024);
    for (const key of ["1", "2", "3"]) await first.set("personal", key, chunk, null);
    await second.set("personal", "1", chunk, null);
    const full = await refusal(second.set("personal", "2", chunk, null));
    expect([full.code, full.extra.resource, full.extra.limit]).toEqual(["quota_exceeded", "local_bytes", LOCAL_BYTES]);
    expect(await second.set("personal", "1", "small", null)).toEqual({ rev: 2 });
    await publicStorage("elsewhere", "a", null, local).set("personal", "1", chunk, null);
  });

  it("names a link's space by its token's hash, not the token", async () => {
    const namespace = await publicNamespace("pub_secret");
    expect(namespace).toMatch(/^[0-9a-f]{16}$/);
    expect(namespace).not.toContain("secret");
    expect(await publicNamespace("pub_secret")).toBe(namespace);
    expect(await publicNamespace("pub_other")).not.toBe(namespace);
  });

  it("says so when the browser keeps nothing", async () => {
    expect((await refusal(publicStorage("ns", "a", null, null).get("personal", "k"))).code).toBe("storage_unavailable");
  });
});

describe("sharedConsent", () => {
  it("is remembered per surface and block", () => {
    const local = memoryStorage();
    const calc = sharedConsent("art_x", "calc", local);
    expect(calc.given()).toBe(false);
    calc.remember();
    expect(sharedConsent("art_x", "calc", local).given()).toBe(true);
    expect(sharedConsent("art_x", "board", local).given()).toBe(false);
    expect(sharedConsent("art_y", "calc", local).given()).toBe(false);
  });
});
