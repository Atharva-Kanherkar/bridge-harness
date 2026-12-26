/**
 * A1: notes sync transport. Push and pull through `PageRoom`, the
 * `cloud_pages` owner registry, the `OwnerCatalog` feed, compaction into R2,
 * and organization policy. Checks from `testing/feat-artifacts.md` (A1).
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as Y from "yjs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64, toBase64, updateIdOf } from "../src/bytes";
import { ROOM_LIMITS } from "../src/page-room";
import { call, callJson, count, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, orgFixture, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";
import { changes, hlc, newPageId, Page, pullPage, pushPage, wireUpdate } from "./pages-fixture";

let key: SigningKey;
let workos: FakeWorkOS;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("pages-key");
});

beforeEach(() => {
  workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

const roomFor = (pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

async function roomRows(pageId: string): Promise<number> {
  return runInDurableObject(roomFor(pageId), (_room, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM updates").one().n,
  );
}

/** Run the room's alarm until it stops re-arming, up to `max` times. */
async function drainAlarms(pageId: string, max = 200): Promise<number> {
  let runs = 0;
  while (runs < max && (await runDurableObjectAlarm(roomFor(pageId)))) runs += 1;
  return runs;
}

/**
 * Run alarms until the tail is compacted and no alarm is left. The room's own
 * alarm also fires in real time; on a slow runner it can be mid-step when
 * `runDurableObjectAlarm` finds nothing scheduled, so wait for it instead of
 * stopping there.
 */
async function compactFully(pageId: string, deadlineMs = 60_000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (await runDurableObjectAlarm(roomFor(pageId))) continue;
    const room = await runInDurableObject(roomFor(pageId), async (_room, state) => ({
      rows: state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM updates").one().n,
      superseded: state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM snapshots WHERE superseded_at IS NOT NULL").one().n,
      alarm: await state.storage.getAlarm(),
    }));
    // A step's D1 writes land after its rows go, so wait for the cleanup queue too.
    const queued = await count("r2_gc_queue", "kind = 'snapshot' AND r2_key LIKE ?", `pages/${pageId}/%`);
    if (room.rows < ROOM_LIMITS.compactRows && room.alarm === null && queued === room.superseded) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("compaction did not settle");
}

describe("push and pull", () => {
  it("round-trips updates, answers a retried push as duplicate, and converges", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const a = new Page();
    const first = await wireUpdate(a.type("Hello"));
    const second = await wireUpdate(a.type(", world"));
    const pushed = await pushPage(alice, pageId, alice.ownerId, [first, second]);
    expect(pushed.status).toBe(200);
    expect(pushed.body.results.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect(pushed.body.head_seq).toBe(2);

    const retried = await pushPage(alice, pageId, alice.ownerId, [second]);
    expect(retried.body.results).toEqual([{ update_id: second.update_id, seq: 2, status: "duplicate" }]);
    expect(await roomRows(pageId)).toBe(2);

    const pulled = await pullPage(alice, pageId, 0);
    expect(pulled.status).toBe(200);
    expect(pulled.body.compacted).toBe(false);
    expect(pulled.body.updates?.map((u) => u.seq)).toEqual([1, 2]);
    expect(pulled.body.updates?.[0]?.person_id).toBe(alice.sub);
    const b = new Y.Doc();
    for (const update of pulled.body.updates ?? []) Y.applyUpdate(b, fromBase64(update.bytes) as Uint8Array);
    expect(b.getText("body").toString()).toBe("Hello, world");
  });

  it("merges concurrent offline edits from two devices with no lost characters", async () => {
    const alice = await fixture.person("alice");
    const laptop = { ...alice, device: `${alice.device}_2` };
    await call("/v1/devices", {
      method: "POST",
      token: alice.token,
      device: laptop.device,
      body: { id: laptop.device, name: "Laptop", platform: "macos" },
    });
    const pageId = newPageId();
    const base = new Page();
    const seed = base.type("shared base. ");
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(seed)]);
    const macA = new Page();
    const macB = new Page();
    Y.applyUpdate(macA.doc, seed);
    Y.applyUpdate(macB.doc, seed);
    const fromA = macA.type("written offline on A. ");
    const fromB = macB.type("written offline on B.", 0);
    await pushPage(laptop, pageId, alice.ownerId, [await wireUpdate(fromB)]);
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(fromA)]);
    const pulled = await pullPage(alice, pageId, 0);
    const merged = new Y.Doc();
    for (const update of pulled.body.updates ?? []) Y.applyUpdate(merged, fromBase64(update.bytes) as Uint8Array);
    const text = merged.getText("body").toString();
    for (const piece of ["shared base. ", "written offline on A. ", "written offline on B."]) expect(text).toContain(piece);
    expect(text.length).toBe("shared base. written offline on A. written offline on B.".length);
  });

  it("refuses a lying update id, a malformed update, a bad actor or HLC, and an oversized update, writing nothing", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const page = new Page();
    const good = await wireUpdate(page.type("x"));
    const other = await wireUpdate(new Page().type("y"));
    const cases: [unknown, number, string][] = [
      [{ ...good, update_id: other.update_id }, 400, "update_id: does not match bytes"],
      [await wireUpdate(new Uint8Array([1, 2, 3, 4, 5, 6, 7])), 400, "not a Yjs v1 update"],
      [{ ...good, actor: "agent:claude:0193f7c2-session" }, 400, "actor: invalid"],
      [{ ...good, actor: "root" }, 400, "actor: invalid"],
      [{ ...good, hlc: "yesterday" }, 400, "hlc: invalid"],
    ];
    for (const [update, status, detail] of cases) {
      const response = await pushPage(alice, pageId, alice.ownerId, [update]);
      expect(response.status, detail).toBe(status);
      expect(response.body.detail ?? "", detail).toContain(detail);
    }
    const big = new Page().type("z".repeat(ROOM_LIMITS.stepBytes / 2 + 1024));
    const tooBig = await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(big)]);
    expect(tooBig.status).toBe(413);
    expect(await count("cloud_pages", "page_id = ?", pageId)).toBe(0);
  });

  it("clamps an HLC stamped more than a minute in the future", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const future = Date.now() + 10 * 60 * 1000;
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("a"), "agent:claude", hlc(future))]);
    const pulled = await pullPage(alice, pageId, 0);
    const stamp = Number(pulled.body.updates?.[0]?.hlc.slice(0, 13));
    expect(stamp).toBeLessThanOrEqual(Date.now());
    expect(pulled.body.updates?.[0]?.actor).toBe("agent:claude");
  });

  it("caps a pull at 4 MiB while always returning at least one update", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const page = new Page();
    const chunk = "w".repeat(500 * 1024);
    for (let batch = 0; batch < 3; batch += 1) {
      const updates = [];
      for (let i = 0; i < 4; i += 1) updates.push(await wireUpdate(page.type(chunk)));
      expect((await pushPage(alice, pageId, alice.ownerId, updates)).status).toBe(200);
    }
    const first = await pullPage(alice, pageId, 0);
    const rows = first.body.updates ?? [];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(12);
    expect(first.body.has_more).toBe(true);
    const rest = await pullPage(alice, pageId, rows.at(-1)?.seq ?? 0);
    expect((rest.body.updates ?? []).length).toBeGreaterThan(0);
  });
});

describe("ownership", () => {
  it("answers 404 for a page registered to another owner and writes nothing to its room", async () => {
    const alice = await fixture.person("alice");
    const mallory = await fixture.person("mallory");
    const pageId = newPageId();
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("private"))]);
    const hijack = await pushPage(mallory, pageId, mallory.ownerId, [await wireUpdate(new Page().type("mine now"))]);
    expect(hijack.status).toBe(404);
    const claimAlice = await pushPage(mallory, pageId, alice.ownerId, [await wireUpdate(new Page().type("x"))]);
    expect(claimAlice.status).toBe(404);
    expect(await roomRows(pageId)).toBe(1);
    expect((await pullPage(mallory, pageId, 0)).status).toBe(404);
    // A page nobody registered looks exactly the same.
    expect((await pullPage(mallory, newPageId(), 0)).status).toBe(404);
  });

  it("refuses a first push into an owner the caller cannot edit", async () => {
    const org = await fixture.organization();
    const outsider = await fixture.person("outsider");
    const pageId = newPageId();
    const refused = await pushPage(outsider, pageId, org.teamA, [await wireUpdate(new Page().type("x"))]);
    expect(refused.status).toBe(404);
    expect(await count("cloud_pages", "page_id = ?", pageId)).toBe(0);
  });

  it("lets every team member edit the team's pages, and keeps a plain org member out of the org space", async () => {
    const org = await fixture.organization();
    const writer: Person = org.member;
    await join(org, writer, org.teamA);
    const pageId = newPageId();
    const pushed = await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("team notes"))]);
    expect(pushed.status).toBe(200);
    const pulled = await pullPage(writer, pageId, 0);
    expect(pulled.status).toBe(200);
    const edited = await pushPage(writer, pageId, org.teamA, [await wireUpdate(new Page().type("member edit"))]);
    expect(edited.status).toBe(200);
    // Team B's members are not in team A.
    const orgPage = newPageId();
    expect((await pushPage(org.member, orgPage, org.ownerId, [await wireUpdate(new Page().type("x"))])).status).toBe(404);
  });
});

describe("owner catalog", () => {
  it("lists a changed page once, and an idle poll returns nothing without touching a room", async () => {
    const alice = await fixture.person("alice");
    const pages = [newPageId(), newPageId(), newPageId()];
    for (const pageId of pages) await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type(pageId))]);
    const feed = await changes(alice, alice.ownerId, 0);
    expect(feed.status).toBe(200);
    expect(feed.body.changes.map((c) => c.page_id).toSorted()).toEqual(pages.toSorted());
    const idle = await changes(alice, alice.ownerId, feed.body.feed_seq);
    expect(idle.body.changes).toEqual([]);
    expect(idle.body.feed_seq).toBe(feed.body.feed_seq);
    expect(idle.body.latest_feed_seq).toBe(feed.body.feed_seq);
  });

  it("coalesces a burst into one delayed bump, flushed by the alarm", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const page = new Page();
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(page.type("a"))]);
    const after = (await changes(alice, alice.ownerId, 0)).body.feed_seq;
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(page.type("b"))]);
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(page.type("c"))]);
    // Inside the window: the feed still shows head 1.
    expect((await changes(alice, alice.ownerId, after)).body.changes).toEqual([]);
    expect(await drainAlarms(pageId)).toBeGreaterThan(0);
    const moved = await changes(alice, alice.ownerId, after);
    expect(moved.body.changes).toEqual([expect.objectContaining({ page_id: pageId, head_seq: 3 })]);
    expect(await runInDurableObject(roomFor(pageId), (_room, state) => state.storage.getAlarm())).toBeNull();
  });

  it("hides another person's feed", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    expect((await changes(bob, alice.ownerId, 0)).status).toBe(404);
  });
});

describe("compaction", () => {
  it("folds 10,000 small updates into one R2 snapshot plus a short tail, then clears its alarm", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const page = new Page();
    for (let batch = 0; batch < 200; batch += 1) {
      const updates = [];
      for (let i = 0; i < 50; i += 1) updates.push(await wireUpdate(page.type(`${(batch * 50 + i) % 10}`)));
      const pushed = await pushPage(alice, pageId, alice.ownerId, updates);
      expect(pushed.status).toBe(200);
    }
    await compactFully(pageId);
    const state = await runInDurableObject(roomFor(pageId), async (_room, storage) => ({
      rows: storage.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM updates").one().n,
      active: storage.storage.sql
        .exec<{ sha256: string; upto_seq: number; r2_key: string }>(
          "SELECT sha256, upto_seq, r2_key FROM snapshots WHERE superseded_at IS NULL",
        )
        .toArray(),
      superseded: storage.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM snapshots WHERE superseded_at IS NOT NULL").one().n,
      alarm: await storage.storage.getAlarm(),
    }));
    expect(state.rows).toBeLessThan(ROOM_LIMITS.compactRows);
    expect(state.active).toHaveLength(1);
    expect(state.alarm).toBeNull();
    const snapshot = state.active[0];
    if (!snapshot) throw new Error("no snapshot");
    expect(snapshot.r2_key).toBe(`pages/${pageId}/state/${snapshot.sha256}.yjs`);
    // Superseded snapshots wait in the cleanup queue for their grace hour.
    expect(await count("r2_gc_queue", "kind = 'snapshot' AND r2_key LIKE ?", `pages/${pageId}/%`)).toBe(state.superseded);

    // A reader from zero gets the snapshot, then the tail, and lands on the same text.
    const pulled = await pullPage(alice, pageId, 0);
    expect(pulled.body.compacted).toBe(true);
    const meta = pulled.body.snapshot;
    if (!meta) throw new Error("no snapshot meta");
    expect(meta.url_path).toBe(`/v1/pages/${pageId}/state/${meta.sha256}`);
    const state2 = await call(meta.url_path, { token: alice.token, device: alice.device });
    expect(state2.status).toBe(200);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(await state2.arrayBuffer()));
    let after = meta.upto_seq;
    for (;;) {
      const tail = await pullPage(alice, pageId, after, 200);
      for (const update of tail.body.updates ?? []) Y.applyUpdate(doc, fromBase64(update.bytes) as Uint8Array);
      after = tail.body.updates?.at(-1)?.seq ?? after;
      if (!tail.body.has_more) break;
    }
    expect(doc.getText("body").toString()).toBe(page.text());
    expect(await count("owner_usage", "owner_id = ? AND snapshot_bytes > 0", alice.ownerId)).toBe(1);
  }, 120_000);

  it("stops after five failed steps on a corrupt row and clears its alarm", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("seed"))]);
    await runInDurableObject(roomFor(pageId), (_room, state) => {
      // A row no update could produce, past the push checks, and enough rows to compact.
      const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
      for (let i = 0; i < ROOM_LIMITS.compactRows + 1; i += 1) {
        state.storage.sql.exec(
          "INSERT INTO updates (seq, update_id, bytes, hlc, person_id, actor, device_id, at) VALUES (?, ?, ?, ?, 'p', 'person', 'd', 'now')",
          100 + i,
          `bad${i}`,
          garbage,
          hlc(),
        );
      }
    });
    await runInDurableObject(roomFor(pageId), (_room, state) => state.storage.setAlarm(Date.now()));
    for (let i = 0; i < ROOM_LIMITS.maxCompactionFailures; i += 1) {
      await runInDurableObject(roomFor(pageId), (_room, state) => state.storage.setAlarm(Date.now()));
      await runDurableObjectAlarm(roomFor(pageId));
    }
    const after = await runInDurableObject(roomFor(pageId), async (_room, state) => ({
      failures: state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'compaction_failures'").one().value,
      status: state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'compaction_status'").one().value,
      alarm: await state.storage.getAlarm(),
    }));
    expect(after).toEqual({ failures: "5", status: "failed", alarm: null });
  });
});

describe("policy", () => {
  it("refuses notes sync for an organization that excludes notes", async () => {
    const org = await fixture.organization();
    const patched = await callJson(`/v1/organizations/${org.id}/policy`, {
      method: "PATCH",
      token: org.owner.token,
      device: org.owner.device,
      body: { collections_allowed: ["settings"] },
    });
    expect(patched.status).toBe(200);
    const refused = await pushPage(org.teamAdmin, newPageId(), org.teamA, [await wireUpdate(new Page().type("x"))]);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("policy_collections_allowed");
    expect((await changes(org.teamAdmin, org.teamA, 0)).body.error).toBe("policy_collections_allowed");
  });
});

describe("encoding", () => {
  it("computes update ids as the first 16 bytes of SHA-256", async () => {
    const bytes = new Uint8Array([0, 0]);
    expect(await updateIdOf(bytes)).toMatch(/^[0-9a-f]{32}$/);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(fromBase64("not base64!")).toBeNull();
  });
});
