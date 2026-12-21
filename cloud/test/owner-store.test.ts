import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ChangeResult, OwnerStore } from "../src/owner-store";
import { change } from "./helpers";

const WRITER = { personId: "user_store", deviceId: "dev_store_0001", audit: null };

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

describe("OwnerStore for shared skills", () => {
  it("leaves excluded collections out of a pull and moves the cursor past them", async () => {
    const stub = store("own_pull_exclude");
    await stub.push(WRITER, [
      change({ id: "a" }),
      change({ collection: "skill", id: "s1", payload: { slug: "one" } }),
      change({ collection: "skill", id: "s2", payload: { slug: "two" } }),
      change({ id: "b" }),
      change({ collection: "skill", id: "s3", payload: { slug: "three" } }),
    ]);
    const all = await stub.pull(0, 500, ["skill"]);
    if ("gone" in all) throw new Error("wiped");
    expect(all.records.map((r) => r.id)).toEqual(["a", "b"]);
    const one = await stub.pull(0, 1, ["skill"]);
    if ("gone" in one) throw new Error("wiped");
    expect([one.records.map((r) => r.id), one.has_more]).toEqual([["a"], true]);
    const two = await stub.pull(one.next_after, 1, ["skill"]);
    if ("gone" in two) throw new Error("wiped");
    expect([two.records.map((r) => r.id), two.has_more]).toEqual([["b"], false]);
    const everything = await stub.pull(0, 500);
    if ("gone" in everything) throw new Error("wiped");
    expect(everything.records).toHaveLength(5);
  });

  it("summarizes live records without their payloads, newest first", async () => {
    const stub = store("own_summaries");
    await stub.push(WRITER, [
      change({ collection: "skill", id: "s1", payload: { name: "One", harnesses: ["claude"], files: [{ path: "SKILL.md", text: "x" }, { path: "é.md", text: "naïve" }] } }),
      change({ collection: "skill", id: "s2", payload: { name: "Two", files: "not a list" } }),
      change({ collection: "skill", id: "s3", payload: { name: "Three" } }),
      change({ id: "other" }),
    ]);
    await stub.push(WRITER, [change({ collection: "skill", id: "s3", base_rev: 1, deleted: true, payload: null })]);
    const rows = await stub.summaries("skill", ["name", "harnesses"], ["files"], ["files"]);
    if (!Array.isArray(rows)) throw new Error("wiped");
    expect(rows.map((row) => [row.id, row.fields.name, row.fields.harnesses, row.lengths.files, row.text_bytes.files])).toEqual([
      ["s2", "Two", null, 0, 0],
      // "x" is one byte and "naïve" six: the text's UTF-8 bytes, not the paths or the JSON around them.
      ["s1", "One", '["claude"]', 2, 7],
    ]);
    expect(rows[1]?.bytes).toBe(new TextEncoder().encode(JSON.stringify({ name: "One", harnesses: ["claude"], files: [{ path: "SKILL.md", text: "x" }, { path: "é.md", text: "naïve" }] })).byteLength);
    await runInDurableObject(stub, (instance: OwnerStore) => {
      expect(() => instance.summaries("skill", ["name') FROM records --"])).toThrow(/not a payload field/);
      expect(() => instance.summaries("skill", [], [], ["files') FROM records --"])).toThrow(/not a payload field/);
    });
  });

  it("checks a unique field and a live cap in the write's own transaction", async () => {
    const stub = store("own_guard");
    const guarded = { ...WRITER, guard: { unique: "slug", maxLive: 2 } };
    const first = await stub.push(guarded, [change({ collection: "skill", id: "s1", payload: { slug: "a" } })]);
    expect(applied(first)).toHaveLength(1);
    const clash = await stub.push(guarded, [change({ collection: "skill", id: "s2", payload: { slug: "a" } })]);
    expect((clash as ChangeResult[])[0]).toMatchObject({ status: "refused", reason: "duplicate" });
    // A record keeps its own slug on update.
    expect(applied(await stub.push(guarded, [change({ collection: "skill", id: "s1", base_rev: 1, payload: { slug: "a", v: 2 } })]))).toHaveLength(1);
    expect(applied(await stub.push(guarded, [change({ collection: "skill", id: "s2", payload: { slug: "b" } })]))).toHaveLength(1);
    const full = await stub.push(guarded, [change({ collection: "skill", id: "s3", payload: { slug: "c" } })]);
    expect((full as ChangeResult[])[0]).toMatchObject({ status: "refused", reason: "limit_reached" });
    // An update of a live record never counts as one more.
    expect(applied(await stub.push(guarded, [change({ collection: "skill", id: "s2", base_rev: 1, payload: { slug: "b", v: 2 } })]))).toHaveLength(1);
    // A removed record frees its slug and its place.
    await stub.push(WRITER, [change({ collection: "skill", id: "s1", base_rev: 2, deleted: true, payload: null })]);
    expect(applied(await stub.push(guarded, [change({ collection: "skill", id: "s4", payload: { slug: "a" } })]))).toHaveLength(1);
  });
});
