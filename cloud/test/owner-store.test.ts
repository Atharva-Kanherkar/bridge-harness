import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ChangeResult, OwnerStore } from "../src/owner-store";
import { change } from "./helpers";

const WRITER = { personId: "user_store", deviceId: "dev_store_0001", orgOwned: false };

function store(name: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(name));
}

function applied(results: unknown): Extract<ChangeResult, { status: "applied" }>[] {
  expect(Array.isArray(results)).toBe(true);
  return (results as ChangeResult[]).filter(
    (r): r is Extract<ChangeResult, { status: "applied" }> => r.status === "applied",
  );
}

describe("OwnerStore", () => {
  it("hands out a seq that only goes up across creates, updates and deletes", async () => {
    const stub = store("own_seq");
    const seqs: number[] = [];
    let results = await stub.push(WRITER, [change({ id: "a" }), change({ id: "b" })]);
    seqs.push(...applied(results).map((r) => r.seq));
    results = await stub.push(WRITER, [change({ id: "a", base_rev: 1, payload: { value: "light" } })]);
    seqs.push(...applied(results).map((r) => r.seq));
    results = await stub.push(WRITER, [change({ id: "b", base_rev: 1, deleted: true, payload: null })]);
    seqs.push(...applied(results).map((r) => r.seq));
    results = await stub.push(WRITER, [change({ id: "b", base_rev: 2, payload: { value: "back" } })]);
    seqs.push(...applied(results).map((r) => r.seq));
    expect(seqs).toEqual([1, 2, 3, 4, 5]);

    const page = await stub.pull(0, 500);
    if ("gone" in page) throw new Error("store unexpectedly wiped");
    expect(page.records.map((r) => [r.id, r.seq, r.rev])).toEqual([
      ["a", 3, 2],
      ["b", 5, 3],
    ]);
  });

  it("stores whatever collection it is handed", async () => {
    const stub = store("own_any_collection");
    const results = await stub.push(WRITER, [
      change({ collection: "taste_rule", id: "r1", payload: { text: "prefer early returns" } }),
      change({ collection: "something_new", id: "x", schema_version: 7, payload: [1, 2, 3] }),
    ]);
    expect(applied(results)).toHaveLength(2);
  });

  it("clears the payload of a tombstone", async () => {
    const stub = store("own_tombstone");
    await stub.push(WRITER, [change({ id: "t", payload: { secret_ish: "value" } })]);
    await stub.push(WRITER, [change({ id: "t", base_rev: 1, deleted: true, payload: null })]);
    const stored = await runInDurableObject(stub, (_instance: OwnerStore, state) =>
      state.storage.sql.exec("SELECT payload, deleted_at FROM records WHERE id = 't'").toArray(),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.payload).toBeNull();
    expect(stored[0]?.deleted_at).toEqual(expect.any(String));
  });

  it("refuses a write to a locked record", async () => {
    const stub = store("own_locked");
    await stub.push(WRITER, [change({ id: "l" })]);
    await runInDurableObject(stub, (_instance: OwnerStore, state) => {
      state.storage.sql.exec("UPDATE records SET locked = 1 WHERE id = 'l'");
    });
    const results = await stub.push(WRITER, [change({ id: "l", base_rev: 1 })]);
    expect(results).toEqual([
      { status: "refused", collection: "settings", id: "l", reason: "locked" },
    ]);
  });

  it("wipes every record and blob, then refuses everything", async () => {
    const stub = store("own_wipe");
    await stub.push(WRITER, [change({ id: "w1" }), change({ id: "w2" })]);
    await runInDurableObject(stub, (_instance: OwnerStore, state) => {
      state.storage.sql.exec(
        "INSERT INTO blobs (key, size, content_type, record_collection, record_id) VALUES ('b1', 3, 'text/plain', 'settings', 'w1')",
      );
    });
    await stub.wipe();
    const tables = await runInDurableObject(stub, (_instance: OwnerStore, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('records', 'blobs')",
        )
        .toArray(),
    );
    expect(tables).toEqual([]);
    expect(await stub.pull(0, 500)).toEqual({ gone: true });
    expect(await stub.push(WRITER, [change({ id: "late" })])).toEqual({ gone: true });
    // Twice is fine.
    await stub.wipe();
    expect(await stub.pull(0, 500)).toEqual({ gone: true });
  });
});
