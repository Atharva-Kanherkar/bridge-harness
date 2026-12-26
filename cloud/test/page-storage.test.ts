/**
 * A9: block storage on a synced page. Checks from `testing/feat-artifacts.md`
 * (A9 part 1 test plan, `page-storage.test.ts`).
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_LIMITS } from "../src/room-storage";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org, type Person } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("storage-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  new WorkosDirectoryFake().install(workos);
  workos.install();
});

afterEach(() => vi.restoreAllMocks());

type Reply = Record<string, unknown> & { error?: string };

const send = (who: SignedIn, path: string, method = "GET", body?: unknown) =>
  callJson<Reply>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });

const roomFor = (pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

interface World {
  org: Org;
  pageId: string;
  artifactId: string;
  owner: Person;
  viewer: Person;
  commenter: Person;
  editor: Person;
  stranger: Person;
}

async function world(): Promise<World> {
  const org = await fixture.organization();
  const pageId = newPageId();
  expect((await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Board"))])).status).toBe(200);
  const made = await send(org.teamAdmin, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status).toBe(201);
  const artifactId = (made.body.artifact as { id: string }).id;
  const viewer = org.member;
  const commenter = await fixture.person("commenter");
  const editor = await fixture.person("editor");
  const stranger = await fixture.person("stranger");
  for (const who of [commenter, editor]) {
    await env.DB.prepare("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?, ?, 'member', 'manual', ?)")
      .bind(org.ownerId, who.sub, new Date().toISOString())
      .run();
  }
  for (const [who, role] of [
    [viewer, "viewer"],
    [commenter, "commenter"],
    [editor, "editor"],
  ] as const) {
    const granted = await send(org.teamAdmin, `/v1/artifacts/${artifactId}/grants/person/${encodeURIComponent(who.sub)}`, "PUT", { role });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
  }
  return { org, pageId, artifactId, owner: org.teamAdmin, viewer, commenter, editor, stranger };
}

const path = (w: World, query: Record<string, string | number> = {}) => {
  const search = new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]));
  return `/v1/pages/${w.pageId}/storage${search.size ? `?${search}` : ""}`;
};
const put = (w: World, who: SignedIn, body: Record<string, unknown>) => send(who, path(w), "PUT", body);
const get = (w: World, who: SignedIn, blockId: string, scope: string, name: string) => send(who, path(w, { block_id: blockId, scope, key: name }));
const del = (w: World, who: SignedIn, query: Record<string, string | number>) => send(who, path(w, query), "DELETE");

async function meta(pageId: string): Promise<Record<string, string>> {
  return runInDurableObject(roomFor(pageId), (_room, state) =>
    Object.fromEntries(state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key LIKE 'storage_%'").toArray().map((row) => [row.key, row.value])),
  );
}

describe("block storage", () => {
  it("keeps two blocks apart even when they use the same key", async () => {
    const w = await world();
    expect((await put(w, w.editor, { block_id: "board", scope: "shared", key: "items", value: "[1]" })).body).toEqual({ rev: 1 });
    expect((await put(w, w.editor, { block_id: "html-2", scope: "shared", key: "items", value: "[2]" })).body).toEqual({ rev: 1 });
    expect((await get(w, w.viewer, "board", "shared", "items")).body).toEqual({ value: "[1]", rev: 1 });
    expect((await get(w, w.viewer, "html-2", "shared", "items")).body).toEqual({ value: "[2]", rev: 1 });
    expect((await get(w, w.viewer, "other", "shared", "items")).body).toEqual({ value: null, rev: 0 });
  });

  it("keeps each person's personal rows their own, the owner's included", async () => {
    const w = await world();
    expect((await put(w, w.viewer, { block_id: "b", scope: "personal", key: "k", value: "viewer's" })).status).toBe(200);
    expect((await put(w, w.owner, { block_id: "b", scope: "personal", key: "k", value: "owner's" })).status).toBe(200);
    expect((await get(w, w.viewer, "b", "personal", "k")).body).toEqual({ value: "viewer's", rev: 1 });
    expect((await get(w, w.owner, "b", "personal", "k")).body).toEqual({ value: "owner's", rev: 1 });
    expect((await get(w, w.editor, "b", "personal", "k")).body).toEqual({ value: null, rev: 0 });
    expect((await get(w, w.viewer, "b", "shared", "k")).body).toEqual({ value: null, rev: 0 });
    const listed = await send(w.owner, path(w, { block_id: "b", scope: "personal" }));
    expect(listed.body).toEqual({ items: [{ key: "k", value: "owner's", rev: 1 }], cursor: null });
  });

  it("refuses a viewer's shared write until the artifact opts in, and hides the page from a stranger", async () => {
    const w = await world();
    const write = { block_id: "b", scope: "shared", key: "k", value: "v" };
    expect((await put(w, w.viewer, write)).body).toEqual({ error: "storage_write_refused" });
    expect((await put(w, w.viewer, write)).status).toBe(403);
    expect((await del(w, w.viewer, { block_id: "b", scope: "shared", key: "k" })).status).toBe(403);
    expect((await put(w, w.commenter, write)).status).toBe(200);
    expect((await put(w, w.stranger, write)).status).toBe(404);
    expect((await get(w, w.stranger, "b", "shared", "k")).status).toBe(404);

    await env.DB.prepare("UPDATE artifacts SET allow_viewer_shared_storage = 1 WHERE id = ?").bind(w.artifactId).run();
    expect((await put(w, w.viewer, { ...write, value: "w" })).body).toEqual({ rev: 2 });
  });

  it("checks if_rev: 0 creates only, a stale rev conflicts with the current value and changes nothing", async () => {
    const w = await world();
    const at = { block_id: "b", scope: "shared", key: "k" };
    expect((await put(w, w.editor, { ...at, value: "one", if_rev: 0 })).body).toEqual({ rev: 1 });
    const again = await put(w, w.commenter, { ...at, value: "two", if_rev: 0 });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "storage_conflict", current_rev: 1, current_value: "one" });
    expect((await put(w, w.commenter, { ...at, value: "two", if_rev: 1 })).body).toEqual({ rev: 2 });
    const stale = await put(w, w.editor, { ...at, value: "three", if_rev: 1 });
    expect(stale.body).toEqual({ error: "storage_conflict", current_rev: 2, current_value: "two" });
    expect((await get(w, w.viewer, "b", "shared", "k")).body).toEqual({ value: "two", rev: 2 });
    expect((await del(w, w.editor, { ...at, if_rev: 1 })).body).toEqual({ error: "storage_conflict", current_rev: 2, current_value: "two" });
    expect((await del(w, w.editor, { ...at, if_rev: 2 })).body).toEqual({ deleted: true });
    expect((await del(w, w.editor, at)).body).toEqual({ deleted: false });
    expect((await put(w, w.editor, { ...at, value: "back", if_rev: 0 })).body).toEqual({ rev: 1 });
  });

  it("refuses bad shapes", async () => {
    const w = await world();
    const ok = { block_id: "b", scope: "shared", key: "k", value: "v" };
    for (const bad of [
      { ...ok, block_id: "no spaces" },
      { ...ok, block_id: "x".repeat(65) },
      { ...ok, scope: "team" },
      { ...ok, key: "" },
      { ...ok, key: "é".repeat(129) },
      { ...ok, value: 5 },
      { ...ok, value: "x".repeat(STORAGE_LIMITS.valueBytes + 1) },
      { ...ok, if_rev: -1 },
      { ...ok, if_rev: 1.5 },
      { ...ok, extra: true },
    ]) {
      const answer = await put(w, w.editor, bad);
      expect(answer.status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    expect((await put(w, w.editor, { ...ok, key: "é".repeat(128) })).status).toBe(200);
    expect((await put(w, w.editor, { ...ok, value: "x".repeat(STORAGE_LIMITS.valueBytes - 1) })).status).toBe(200);
    expect((await send(w.editor, path(w, { block_id: "b", scope: "shared", key: "k", limit: 3 }))).status).toBe(400);
    expect((await send(w.editor, path(w, { block_id: "b", scope: "shared", limit: 101 }))).status).toBe(400);
  });

  it("lists by prefix in pages", async () => {
    const w = await world();
    for (const name of ["a1", "a2", "a3", "b1"]) expect((await put(w, w.editor, { block_id: "b", scope: "shared", key: name, value: name })).status).toBe(200);
    const first = await send(w.viewer, path(w, { block_id: "b", scope: "shared", prefix: "a", limit: 2 }));
    expect(first.body).toEqual({ items: [{ key: "a1", value: "a1", rev: 1 }, { key: "a2", value: "a2", rev: 1 }], cursor: "a2" });
    const second = await send(w.viewer, path(w, { block_id: "b", scope: "shared", prefix: "a", limit: 2, cursor: "a2" }));
    expect(second.body).toEqual({ items: [{ key: "a3", value: "a3", rev: 1 }], cursor: null });
  });
});

describe("storage bounds", () => {
  it("moves the counters by the exact difference on overwrite and delete", async () => {
    const w = await world();
    const at = { block_id: "b", scope: "personal", key: "kk" };
    await put(w, w.editor, { ...at, value: "1234" });
    expect(await meta(w.pageId)).toEqual({ storage_keys: "1", storage_bytes: "6", [`storage_personal:${w.editor.sub}`]: "6" });
    await put(w, w.editor, { ...at, value: "12" });
    expect(await meta(w.pageId)).toEqual({ storage_keys: "1", storage_bytes: "4", [`storage_personal:${w.editor.sub}`]: "4" });
    await put(w, w.editor, { block_id: "b", scope: "shared", key: "s", value: "xyz" });
    expect(await meta(w.pageId)).toMatchObject({ storage_keys: "2", storage_bytes: "8", [`storage_personal:${w.editor.sub}`]: "4" });
    await del(w, w.editor, { block_id: "b", scope: "personal", key: "kk" });
    expect(await meta(w.pageId)).toEqual({ storage_keys: "1", storage_bytes: "4", [`storage_personal:${w.editor.sub}`]: "0" });
  });

  it("caps one person's personal state at 512 KiB without starving anyone else", async () => {
    const w = await world();
    const big = "x".repeat(200 * 1024);
    expect((await put(w, w.viewer, { block_id: "b", scope: "personal", key: "a", value: big })).status).toBe(200);
    expect((await put(w, w.viewer, { block_id: "c", scope: "personal", key: "a", value: big })).status).toBe(200);
    const over = await put(w, w.viewer, { block_id: "d", scope: "personal", key: "a", value: big });
    expect(over.status).toBe(413);
    expect(over.body).toEqual({ error: "quota_exceeded", resource: "personal_bytes", limit: STORAGE_LIMITS.personalBytes, used: 2 * (200 * 1024 + 1) });
    // Shrinking always works, and another reader still has room.
    expect((await put(w, w.viewer, { block_id: "b", scope: "personal", key: "a", value: "small" })).status).toBe(200);
    expect((await put(w, w.editor, { block_id: "d", scope: "personal", key: "a", value: big })).status).toBe(200);
  });

  it("caps keys at 5,000 and bytes at 20 MiB per page", async () => {
    const w = await world();
    await runInDurableObject(roomFor(w.pageId), (_room, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('storage_keys', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(STORAGE_LIMITS.keys));
    });
    const keys = await put(w, w.editor, { block_id: "b", scope: "shared", key: "new", value: "v" });
    expect(keys.body).toEqual({ error: "quota_exceeded", resource: "storage_keys", limit: STORAGE_LIMITS.keys, used: STORAGE_LIMITS.keys });
    await runInDurableObject(roomFor(w.pageId), (_room, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'storage_keys'");
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('storage_bytes', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(STORAGE_LIMITS.totalBytes - 4));
    });
    expect((await put(w, w.editor, { block_id: "b", scope: "shared", key: "k", value: "v" })).status).toBe(200);
    const bytes = await put(w, w.editor, { block_id: "b", scope: "shared", key: "k2", value: "vvvv" });
    expect(bytes.body).toEqual({ error: "quota_exceeded", resource: "storage_bytes", limit: STORAGE_LIMITS.totalBytes, used: STORAGE_LIMITS.totalBytes - 2 });
  });
});

describe("snapshot for a publish", () => {
  it("returns every shared row, sorted, to an editor or owner only", async () => {
    const w = await world();
    await put(w, w.editor, { block_id: "z", scope: "shared", key: "b", value: "2" });
    await put(w, w.editor, { block_id: "z", scope: "shared", key: "a", value: "1" });
    await put(w, w.editor, { block_id: "a", scope: "shared", key: "k", value: "0" });
    await put(w, w.editor, { block_id: "a", scope: "personal", key: "secret", value: "mine" });
    const taken = await send(w.owner, `/v1/pages/${w.pageId}/storage/snapshot`);
    expect(taken.status).toBe(200);
    expect(JSON.stringify(taken.body)).toBe(JSON.stringify({ too_large: false, blocks: { a: { k: "0" }, z: { a: "1", b: "2" } } }));
    expect((await send(w.commenter, `/v1/pages/${w.pageId}/storage/snapshot`)).status).toBe(403);
  });

  it("says too_large past 2 MiB instead of returning rows", async () => {
    const w = await world();
    const value = "x".repeat(250 * 1024);
    for (let index = 0; index < 9; index++) expect((await put(w, w.editor, { block_id: "b", scope: "shared", key: `k${index}`, value })).status).toBe(200);
    const taken = await send(w.editor, `/v1/pages/${w.pageId}/storage/snapshot`);
    expect(taken.body).toMatchObject({ too_large: true });
  });
});
