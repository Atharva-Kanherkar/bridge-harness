/**
 * A12: the hibernation guard. PageRoom and OwnerCatalog must go back to sleep:
 * no timers, hibernatable sockets only, the keep-alive answered without
 * waking the object, and no alarm left once the work is flushed. PurgeQueue's
 * idle check runs in the pages Worker (`pages/test/hibernation-guard.test.ts`).
 * Checks from `testing/feat-artifacts.md` (A12 part 4 test plan).
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFrame, KIND } from "../src/live-frames";
import type { PageRoom } from "../src/page-room";
import { call, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { GUARDED_SOURCES, scanForWakers } from "./hibernation-scan";
import { orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

describe("static check", () => {
  const sources = JSON.parse(env.HIBERNATION_SOURCES) as Record<string, string>;

  it("reads every guarded file", () => {
    expect(Object.keys(sources).toSorted()).toEqual([...GUARDED_SOURCES].toSorted());
    for (const text of Object.values(sources)) expect(text.length).toBeGreaterThan(100);
  });

  it("finds no timer and no raw accept in the Durable Object sources", () => {
    const found = Object.entries(sources).flatMap(([file, text]) => scanForWakers(file, text));
    expect(found).toEqual([]);
    // The room accepts through the hibernation API.
    expect(sources["src/page-room.ts"]).toContain("this.ctx.acceptWebSocket(");
  });

  it("catches each kind of waker and allows a fetch abort timeout", () => {
    const bad = [
      "const t = setInterval(() => this.tick(), 1000);",
      "setTimeout(() => this.flush(), 500);",
      "server.accept();",
      "const ok = setTimeout(() => controller.abort(), 5_000);",
      "// setInterval( in a comment is fine",
      "/* server.accept() in a block comment */",
      'const url = "https://example.test/path"; setTimeout(run, 1);',
    ].join("\n");
    expect(scanForWakers("fixture.ts", bad).map((v) => [v.line, v.rule])).toEqual([
      [1, "set_interval"],
      [2, "set_timeout"],
      [3, "raw_accept"],
      [7, "set_timeout"],
    ]);
  });
});

let key: SigningKey;
let workos: FakeWorkOS;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("hibernation-key");
});

beforeEach(() => {
  workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

const roomFor = (pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function waitFor(read: () => boolean, what: string, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!read()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await tick();
  }
}

describe("runtime check", () => {
  it("answers ping without waking the room, flushes an edit, and leaves no alarm once idle", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const page = new Page();
    expect((await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(page.type("# Idle\n\nhello"))])).status).toBe(200);

    const upgraded = await call(`/v1/pages/${pageId}/ws`, { token: alice.token, device: alice.device, headers: { upgrade: "websocket" } });
    expect(upgraded.status).toBe(101);
    const ws = upgraded.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    const texts: string[] = [];
    let binary = 0;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") texts.push(event.data);
      else binary += 1;
    });
    ws.send(encodeFrame(KIND.syncStep1, { lastSeq: 0 }));
    await waitFor(() => binary > 0, "sync_step2");

    const before = await runInDurableObject(roomFor(pageId), (room: PageRoom) => room.liveMessages);
    for (let i = 0; i < 5; i += 1) ws.send("ping");
    await waitFor(() => texts.length >= 5, "five pongs");
    expect(texts).toEqual(["pong", "pong", "pong", "pong", "pong"]);
    expect(await runInDurableObject(roomFor(pageId), (room: PageRoom) => room.liveMessages)).toBe(before);

    // Edits arm the catalog bump; the alarm flushes them.
    for (const text of ["a", "b", "c"]) {
      expect((await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(page.type(text))])).status).toBe(200);
    }
    let runs = 0;
    while (runs < 50 && (await runDurableObjectAlarm(roomFor(pageId)))) runs += 1;
    expect(runs).toBeGreaterThan(0);

    ws.close(1000);
    await waitFor(() => true, "close");
    const idle = await runInDurableObject(roomFor(pageId), async (_room, state) => ({
      alarm: await state.storage.getAlarm(),
      dirty: state.storage.sql.exec<{ v: string }>("SELECT value AS v FROM meta WHERE key = 'dirty_catalog'").toArray()[0]?.v ?? "0",
    }));
    expect(idle).toEqual({ alarm: null, dirty: "0" });
  });

  it("leaves no alarm on the owner catalog after it records a bump", async () => {
    const alice = await fixture.person("bob");
    const pageId = newPageId();
    expect((await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("x"))])).status).toBe(200);
    const catalog = env.OWNER_CATALOG.get(env.OWNER_CATALOG.idFromName(alice.ownerId));
    expect(await runInDurableObject(catalog, (_c, state) => state.storage.getAlarm())).toBeNull();
  });
});
