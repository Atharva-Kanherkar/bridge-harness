// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { NO_SHARED_STORAGE, personalOnly } from "./AppBlock";
import type { BlockStorage } from "./rpc";

function store(): BlockStorage & { [K in keyof BlockStorage]: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async () => ({ value: "v", rev: 1 })),
    set: vi.fn(async () => ({ rev: 2 })),
    delete: vi.fn(async () => ({ deleted: true })),
    list: vi.fn(async () => ({ items: [], cursor: null })),
  };
}

describe("an app block's storage", () => {
  it("reaches personal state and refuses shared state without touching it", async () => {
    const inner = store();
    const storage = personalOnly(inner);
    await expect(storage.get("personal", "k")).resolves.toEqual({ value: "v", rev: 1 });
    await expect(storage.set("personal", "k", "v", null)).resolves.toEqual({ rev: 2 });
    const refusals = [
      storage.get("shared", "k"),
      storage.set("shared", "k", "what the view read from the reader's Linear", null),
      storage.delete("shared", "k", null),
      storage.list("shared", { prefix: "", cursor: null, limit: 10 }),
    ];
    for (const refusal of refusals) await expect(refusal).rejects.toMatchObject({ code: "storage_unavailable", message: NO_SHARED_STORAGE });
    expect(inner.get).toHaveBeenCalledTimes(1);
    expect(inner.set).toHaveBeenCalledTimes(1);
    expect(inner.delete).not.toHaveBeenCalled();
    expect(inner.list).not.toHaveBeenCalled();
  });
});
