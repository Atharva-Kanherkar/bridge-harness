/**
 * A7: the live lane. The upgrade route, the frames, awareness, revocation and
 * the inline recheck. Checks from `testing/feat-artifacts.md` (A7 test plan).
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as Y from "yjs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64, updateIdOf } from "../src/bytes";
import { decodeFrame, encodeFrame, KIND, type Frame } from "../src/live-frames";
import { LIVE_LIMITS, type LiveAttachment, type PageRoom } from "../src/page-room";
import { loadGoverned } from "../src/artifacts";
import { takedownArtifact } from "../src/takedown";
import { call, callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org } from "./org-fixture";
import { hlc, newPageId, Page, pullPage, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let workos: FakeWorkOS;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("live-key");
});

beforeEach(() => {
  workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

const roomFor = (pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

interface Live {
  ws: WebSocket;
  frames: Frame[];
  texts: string[];
  closed: Promise<CloseEvent>;
  closeCode: () => number | null;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function waitFor<T>(read: () => T | undefined | null | false, what: string, ms = 2000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await tick();
  }
}

function upgrade(who: SignedIn, pageId: string, headers: Record<string, string> = { upgrade: "websocket" }) {
  return call(`/v1/pages/${pageId}/ws`, { token: who.token, device: who.device, headers });
}

async function connect(who: SignedIn, pageId: string): Promise<Live> {
  const response = await upgrade(who, pageId);
  if (response.status !== 101) throw new Error(`upgrade answered ${response.status}: ${await response.text()}`);
  const ws = response.webSocket;
  if (!ws) throw new Error("no socket");
  ws.accept();
  const frames: Frame[] = [];
  const texts: string[] = [];
  let code: number | null = null;
  // The test client hands binary messages over as Blobs; read them in order.
  let order = Promise.resolve();
  ws.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer | Blob;
    order = order.then(async () => {
      if (typeof data === "string") {
        texts.push(data);
        return;
      }
      const frame = decodeFrame(data instanceof Blob ? await data.arrayBuffer() : data);
      if (frame) frames.push(frame);
      return;
    });
  });
  const closed = new Promise<CloseEvent>((resolve) =>
    ws.addEventListener("close", (event) => {
      code = event.code;
      resolve(event);
    }),
  );
  return { ws, frames, texts, closed, closeCode: () => code };
}

const ofKind = (live: Live, kind: number) => live.frames.filter((frame) => frame.kind === kind);

async function syncUpdate(bytes: Uint8Array, header: Record<string, unknown> = {}) {
  return encodeFrame(KIND.syncUpdate, { updateId: await updateIdOf(bytes), hlc: hlc(), actor: "person", ...header }, bytes);
}

/** A team page whose team admin owns it, with an artifact the test shares from. */
async function teamPage(): Promise<{ org: Org; pageId: string; artifactId: string }> {
  const org = await fixture.organization();
  const pageId = newPageId();
  expect((await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${pageId}/artifact`, {
    method: "POST",
    token: org.teamAdmin.token,
    device: org.teamAdmin.device,
  });
  expect(made.status).toBe(201);
  return { org, pageId, artifactId: made.body.artifact.id };
}

function grant(org: Org, artifactId: string, personId: string, role: string) {
  return callJson(`/v1/artifacts/${artifactId}/grants/person/${encodeURIComponent(personId)}`, {
    method: "PUT",
    token: org.teamAdmin.token,
    device: org.teamAdmin.device,
    body: { role },
  });
}

function ungrant(org: Org, artifactId: string, personId: string) {
  return callJson(`/v1/artifacts/${artifactId}/grants/person/${encodeURIComponent(personId)}`, {
    method: "DELETE",
    token: org.teamAdmin.token,
    device: org.teamAdmin.device,
  });
}

async function liveCount(pageId: string): Promise<number> {
  return runInDurableObject(roomFor(pageId), (_room, state) => state.getWebSockets().length);
}

describe("the upgrade", () => {
  it("needs Upgrade: websocket, an editor, and refuses page tokens", async () => {
    const { org, pageId, artifactId } = await teamPage();
    const plain = await upgrade(org.teamAdmin, pageId, {});
    expect(plain.status).toBe(426);
    expect(((await plain.json()) as { error: string }).error).toBe("upgrade_required");

    // A member of the org outside team A, at each role below editor, and with none.
    expect((await upgrade(org.member, pageId)).status).toBe(404);
    for (const role of ["viewer", "commenter"]) {
      expect((await grant(org, artifactId, org.member.sub, role)).status).toBe(200);
      expect((await upgrade(org.member, pageId)).status, role).toBe(404);
    }
    expect(await liveCount(pageId)).toBe(0);
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const editor = await connect(org.member, pageId);
    expect(await liveCount(pageId)).toBe(1);
    editor.ws.close(1000);

    // A page that no one registered looks the same as one the caller cannot edit.
    expect((await upgrade(org.teamAdmin, newPageId())).status).toBe(404);
    // A page token is never a way in.
    const minted = await callJson<{ token: string }>(`/v1/pages/${pageId}/tokens`, {
      method: "POST",
      token: org.teamAdmin.token,
      device: org.teamAdmin.device,
      body: { harness: "claude" },
    });
    if (minted.status === 201) {
      const tokenCall = await call(`/v1/pages/${pageId}/ws`, { token: minted.body.token, headers: { upgrade: "websocket" } });
      expect(tokenCall.status).toBe(401);
    }
  });

  it("refuses the 101st socket with 503 room_full", async () => {
    const { org, pageId } = await teamPage();
    const limits = LIVE_LIMITS as { maxSockets: number };
    const cap = limits.maxSockets;
    limits.maxSockets = 2;
    try {
      const first = await connect(org.teamAdmin, pageId);
      const second = await connect(org.teamAdmin, pageId);
      const third = await upgrade(org.teamAdmin, pageId);
      expect(third.status).toBe(503);
      expect(((await third.json()) as { error: string }).error).toBe("room_full");
      first.ws.close(1000);
      second.ws.close(1000);
    } finally {
      limits.maxSockets = cap;
    }
  });
});

describe("sync", () => {
  it("answers sync_step1 with the tail, and stores, acks and broadcasts an update under the verified person", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const owner = await connect(org.teamAdmin, pageId);
    const editor = await connect(org.member, pageId);

    editor.ws.send(encodeFrame(KIND.syncStep1, { lastSeq: 0 }));
    const step2 = await waitFor(() => ofKind(editor, KIND.syncStep2)[0], "sync_step2");
    expect(step2.header.headSeq).toBe(1);
    const rows = step2.header.updates as { seq: number; len: number }[];
    expect(rows.map((row) => row.seq)).toEqual([1]);
    expect(step2.body.byteLength).toBe(rows[0]?.len);
    expect(step2.header.more).toBe(false);

    const doc = new Y.Doc();
    Y.applyUpdate(doc, step2.body);
    const pending: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => pending.push(update));
    doc.getText("body").insert(doc.getText("body").length, " world");
    const bytes = Y.mergeUpdates(pending);
    // A forged person, device and name in the header are ignored.
    editor.ws.send(await syncUpdate(bytes, { personId: org.owner.sub, deviceId: "forged", displayName: "Owner" }));
    const ack = await waitFor(() => ofKind(editor, KIND.syncAck)[0], "sync_ack");
    expect(ack.header).toMatchObject({ seq: 2, status: "applied" });
    const broadcast = await waitFor(() => ofKind(owner, KIND.syncBroadcast)[0], "broadcast");
    expect(broadcast.header).toMatchObject({ seq: 2, personId: org.member.sub, deviceId: org.member.device, actor: "person" });
    expect(Array.from(broadcast.body)).toEqual(Array.from(bytes));
    expect(ofKind(editor, KIND.syncBroadcast)).toHaveLength(0);

    const pulled = await pullPage(org.teamAdmin, pageId, 1);
    expect(pulled.body.updates?.[0]).toMatchObject({ seq: 2, person_id: org.member.sub });
    // A retry of the same update is a duplicate, not a second row.
    editor.ws.send(await syncUpdate(bytes));
    await waitFor(() => ofKind(editor, KIND.syncAck)[1], "second ack");
    expect(ofKind(editor, KIND.syncAck)[1]?.header).toMatchObject({ seq: 2, status: "duplicate" });
    owner.ws.close(1000);
    editor.ws.close(1000);
  });

  it("sends a push made over HTTP to open sockets", async () => {
    const { org, pageId } = await teamPage();
    const live = await connect(org.teamAdmin, pageId);
    const update = await wireUpdate(new Page().type("from a pass"));
    expect((await pushPage(org.teamAdmin, pageId, org.teamA, [update])).status).toBe(200);
    const broadcast = await waitFor(() => ofKind(live, KIND.syncBroadcast)[0], "broadcast");
    expect(broadcast.header).toMatchObject({ seq: 2, updateId: update.update_id });
    live.ws.close(1000);
  });

  it("answers a compacted lastSeq with the snapshot to start from", async () => {
    const { org, pageId } = await teamPage();
    await runInDurableObject(roomFor(pageId), (_room, state) => {
      state.storage.sql.exec(
        `INSERT INTO snapshots (sha256, upto_seq, r2_key, size_bytes, last_actor, last_person_id, last_hlc, superseded_at, created_at)
         VALUES (?, 1, 'pages/x/state/y.yjs', 10, 'person', NULL, ?, NULL, ?)`,
        "a".repeat(64),
        hlc(),
        new Date().toISOString(),
      );
    });
    const live = await connect(org.teamAdmin, pageId);
    live.ws.send(encodeFrame(KIND.syncStep1, { lastSeq: 0 }));
    const step2 = await waitFor(() => ofKind(live, KIND.syncStep2)[0], "sync_step2");
    expect(step2.header.snapshot).toMatchObject({ sha256: "a".repeat(64), upto_seq: 1, url_path: `/v1/pages/${pageId}/state/${"a".repeat(64)}` });
    expect(JSON.stringify(step2.header)).not.toContain("r2_key");
    live.ws.close(1000);
  });

  it("answers a malformed frame with an error and keeps the socket and its peers", async () => {
    const { org, pageId } = await teamPage();
    const one = await connect(org.teamAdmin, pageId);
    const two = await connect(org.teamAdmin, pageId);
    one.ws.send(new Uint8Array([9, 9, 9]));
    one.ws.send("hello");
    one.ws.send(encodeFrame(KIND.syncUpdate, { updateId: "0".repeat(32), hlc: hlc(), actor: "person" }, new Uint8Array([1, 2, 3])));
    one.ws.send(encodeFrame(KIND.syncUpdate, { updateId: "x", hlc: hlc(), actor: "root" }, new Uint8Array([1])));
    await waitFor(() => ofKind(one, KIND.error).length >= 4 && true, "four errors");
    expect(ofKind(one, KIND.error).map((frame) => frame.header.code)).toEqual(["bad_frame", "bad_frame", "bad_update", "bad_update"]);
    expect(one.closeCode()).toBeNull();
    expect(two.frames).toHaveLength(0);
    expect(await liveCount(pageId)).toBe(2);
    one.ws.close(1000);
    two.ws.close(1000);
  });
});

describe("awareness", () => {
  it("relays carets under the verified name, drops oversize and fast frames, stores nothing, and removes a caret on close", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const owner = await connect(org.teamAdmin, pageId);
    const editor = await connect(org.member, pageId);
    const rowsBefore = await runInDurableObject(roomFor(pageId), (_room, state) => ({
      meta: state.storage.sql.exec("SELECT count(*) AS n FROM meta").one().n,
      updates: state.storage.sql.exec("SELECT count(*) AS n FROM updates").one().n,
    }));

    editor.ws.send(encodeFrame(KIND.awareness, { clientId: "c1", anchor: toBase64(new Uint8Array([1, 2])), head: null, blockHint: "math", personId: org.owner.sub, displayName: "The CEO", color: "#000000" }));
    const relayed = await waitFor(() => ofKind(owner, KIND.awareness)[0], "awareness");
    expect(relayed.header).toMatchObject({ clientId: "c1", personId: org.member.sub, blockHint: "math" });
    expect(relayed.header.displayName).not.toBe("The CEO");
    expect(relayed.header.color).not.toBe("#000000");

    // Over 4 KB: dropped, socket kept.
    editor.ws.send(encodeFrame(KIND.awareness, { clientId: "c1", anchor: "A".repeat(5000) }));
    // Past 10 a second: the rest are dropped.
    for (let i = 0; i < 20; i += 1) editor.ws.send(encodeFrame(KIND.awareness, { clientId: "c1", anchor: toBase64(new Uint8Array([i])) }));
    await waitFor(() => ofKind(owner, KIND.awareness).length >= 2 && true, "a few relays");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ofKind(owner, KIND.awareness).length).toBeLessThanOrEqual(LIVE_LIMITS.awarenessPerSecond + 1);
    expect(editor.closeCode()).toBeNull();

    const rowsAfter = await runInDurableObject(roomFor(pageId), (_room, state) => ({
      meta: state.storage.sql.exec("SELECT count(*) AS n FROM meta").one().n,
      updates: state.storage.sql.exec("SELECT count(*) AS n FROM updates").one().n,
    }));
    expect(rowsAfter).toEqual(rowsBefore);
    const objects = await env.PAGES_BUCKET.list({ prefix: `pages/${pageId}/` });
    expect(objects.objects).toHaveLength(0);

    editor.ws.close(1000, "bye");
    const removed = await waitFor(() => ofKind(owner, KIND.awarenessRemove)[0], "awareness_remove");
    expect(removed.header).toEqual({ clientId: "c1" });
    owner.ws.close(1000);
  });

  it("keeps the caret's client id across a reloaded attachment, so close still removes it", async () => {
    const { org, pageId } = await teamPage();
    const owner = await connect(org.teamAdmin, pageId);
    const other = await connect(org.teamAdmin, pageId);
    other.ws.send(encodeFrame(KIND.awareness, { clientId: "keep-me" }));
    await waitFor(() => ofKind(owner, KIND.awareness)[0], "awareness");
    const ids = await runInDurableObject(roomFor(pageId), (_room, state) =>
      state.getWebSockets().map((ws) => (ws.deserializeAttachment() as LiveAttachment).awarenessClientId),
    );
    expect(ids).toContain("keep-me");
    other.ws.close(1001);
    await waitFor(() => ofKind(owner, KIND.awarenessRemove)[0], "awareness_remove");
    owner.ws.close(1000);
  });
});

describe("keep-alive", () => {
  it('answers "ping" with "pong" without waking webSocketMessage', async () => {
    const { org, pageId } = await teamPage();
    const live = await connect(org.teamAdmin, pageId);
    live.ws.send(encodeFrame(KIND.syncStep1, { lastSeq: 0 }));
    await waitFor(() => ofKind(live, KIND.syncStep2)[0], "sync_step2");
    const before = await runInDurableObject(roomFor(pageId), (room: PageRoom) => room.liveMessages);
    for (let i = 0; i < 3; i += 1) live.ws.send("ping");
    await waitFor(() => live.texts.length >= 3 && true, "three pongs");
    expect(live.texts).toEqual(["pong", "pong", "pong"]);
    const after = await runInDurableObject(roomFor(pageId), (room: PageRoom) => room.liveMessages);
    expect(after).toBe(before);
    live.ws.close(1000);
  });
});

describe("revocation", () => {
  it("closes an editor's socket 4403 when their grant is removed or lowered, and drops their caret", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const owner = await connect(org.teamAdmin, pageId);
    const editor = await connect(org.member, pageId);
    editor.ws.send(encodeFrame(KIND.awareness, { clientId: "gone" }));
    await waitFor(() => ofKind(owner, KIND.awareness)[0], "awareness");

    expect((await grant(org, artifactId, org.member.sub, "viewer")).status).toBe(200);
    await editor.closed;
    expect(editor.closeCode()).toBe(4403);
    await waitFor(() => ofKind(owner, KIND.awarenessRemove)[0], "awareness_remove");
    // The owner keeps editing.
    expect(owner.closeCode()).toBeNull();
    expect(await liveCount(pageId)).toBe(1);

    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const again = await connect(org.member, pageId);
    expect((await ungrant(org, artifactId, org.member.sub)).status).toBe(200);
    await again.closed;
    expect(again.closeCode()).toBe(4403);
    owner.ws.close(1000);
  });

  it("closes a shared editor 4403 when the artifact is deleted, and keeps the owner", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const owner = await connect(org.teamAdmin, pageId);
    const editor = await connect(org.member, pageId);
    const deleted = await call(`/v1/artifacts/${artifactId}`, { method: "DELETE", token: org.teamAdmin.token, device: org.teamAdmin.device });
    expect(deleted.status).toBeLessThan(300);
    await editor.closed;
    expect(editor.closeCode()).toBe(4403);
    expect(owner.closeCode()).toBeNull();
    owner.ws.close(1000);
  });

  it("closes a shared editor 4403 on a takedown, refuses them again, and keeps the owner", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const owner = await connect(org.teamAdmin, pageId);
    const editor = await connect(org.member, pageId);
    const loaded = await loadGoverned(env.DB, artifactId);
    if (!loaded) throw new Error("no artifact");
    expect(await takedownArtifact(env, loaded, { personId: null, label: "ops" }, "phishing", Date.now())).toBe(true);
    await editor.closed;
    expect(editor.closeCode()).toBe(4403);
    expect(owner.closeCode()).toBeNull();
    expect((await upgrade(org.member, pageId)).status).toBe(404);
    const audit = await env.DB.prepare("SELECT org_id FROM audit_events WHERE action = 'artifact.takedown' AND target_id = ?").bind(artifactId).first<{ org_id: string }>();
    expect(audit?.org_id).toBe(org.id);
    owner.ws.close(1000);
  });

  it("revoke closes by person and by session at once", async () => {
    const { org, pageId } = await teamPage();
    const one = await connect(org.teamAdmin, pageId);
    const two = await connect(org.teamAdmin, pageId);
    const closed = await roomFor(pageId).revoke({ personId: org.teamAdmin.sub, reason: "test" });
    expect(closed).toBe(2);
    await Promise.all([one.closed, two.closed]);
    expect([one.closeCode(), two.closeCode()]).toEqual([4403, 4403]);

    const three = await connect(org.teamAdmin, pageId);
    const sid = await runInDurableObject(roomFor(pageId), (_room, state) => (state.getWebSockets()[0]?.deserializeAttachment() as LiveAttachment | undefined)?.sessionId);
    if (!sid) throw new Error("no open socket");
    expect(await roomFor(pageId).revoke({ sessionId: sid, reason: "test" })).toBe(1);
    await three.closed;
    expect(three.closeCode()).toBe(4403);
  });

  it("closes 4403 on the next message past the minute when access ended with no revoke, and before a broadcast to a listener", async () => {
    const { org, pageId, artifactId } = await teamPage();
    expect((await grant(org, artifactId, org.member.sub, "editor")).status).toBe(200);
    const talker = await connect(org.member, pageId);
    const listener = await connect(org.member, pageId);
    const owner = await connect(org.teamAdmin, pageId);
    // Access ends behind the room's back.
    await env.DB.prepare("DELETE FROM artifact_grants WHERE artifact_id = ?").bind(artifactId).run();
    await runInDurableObject(roomFor(pageId), (_room, state) => {
      for (const ws of state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as LiveAttachment;
        ws.serializeAttachment({ ...attachment, recheckAfter: 0 });
      }
    });
    talker.ws.send(encodeFrame(KIND.awareness, { clientId: "late" }));
    await talker.closed;
    expect(talker.closeCode()).toBe(4403);
    expect(ofKind(owner, KIND.awareness)).toHaveLength(0);

    // The owner writes; the listener is rechecked before it would hear it.
    owner.ws.send(await syncUpdate(new Page().type("secret")));
    await listener.closed;
    expect(listener.closeCode()).toBe(4403);
    expect(ofKind(listener, KIND.syncBroadcast)).toHaveLength(0);
    expect(owner.closeCode()).toBeNull();
    owner.ws.close(1000);
  });
});

describe("idle", () => {
  it("leaves no socket and no alarm once everyone closes", async () => {
    const { org, pageId } = await teamPage();
    // Let the first push's catalog bump settle.
    await runInDurableObject(roomFor(pageId), async (_room, state) => {
      await state.storage.deleteAlarm();
    });
    const one = await connect(org.teamAdmin, pageId);
    const two = await connect(org.teamAdmin, pageId);
    one.ws.send(encodeFrame(KIND.awareness, { clientId: "a" }));
    two.ws.send(encodeFrame(KIND.syncStep1, { lastSeq: 0 }));
    await waitFor(() => ofKind(two, KIND.syncStep2)[0], "sync_step2");
    one.ws.close(1000);
    two.ws.close(1000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const state = await runInDurableObject(roomFor(pageId), async (_room, storage) => ({
      sockets: storage.getWebSockets().length,
      alarm: await storage.storage.getAlarm(),
    }));
    expect(state).toEqual({ sockets: 0, alarm: null });
  });
});
