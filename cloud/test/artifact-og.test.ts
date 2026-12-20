/**
 * A10 part 3: a public link's preview image. Only someone who may share the
 * page sets it, only while the public link is on, and only as a real PNG of
 * at most 500 KB that hashes to its path; a replaced or deleted image is
 * queued for deletion.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("og-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

type Reply = { artifact: { id: string; public_link_role: string | null }; error?: string };

function png(seed: number, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < size; i++) bytes[i] = (seed * 31 + i) % 256;
  return bytes;
}

async function artifactFor(who: SignedIn): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, who.ownerId, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  const made = await callJson<Reply>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: who.token, device: who.device });
  expect(made.status).toBe(201);
  return made.body.artifact.id;
}

const send = (who: SignedIn, path: string, method: string, body?: unknown) =>
  callJson<Reply>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });

async function putOg(who: SignedIn, artifactId: string, bytes: Uint8Array, hash?: string) {
  const digest = hash ?? (await sha256Hex(bytes));
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/og/${digest}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${who.token}`, "x-bridge-device": who.device, "content-type": "image/png" },
      body: bytes,
    }),
  );
  return { hash: digest, status: response.status, body: (await response.json()) as Reply };
}

const ogHash = async (id: string) =>
  (await env.DB.prepare("SELECT og_image_hash FROM artifacts WHERE id = ?").bind(id).first<{ og_image_hash: string | null }>())?.og_image_hash ?? null;
const queued = async (id: string) =>
  (await env.DB.prepare("SELECT r2_key FROM r2_gc_queue WHERE kind = 'og' AND r2_key LIKE ?").bind(`artifacts/${id}/og/%`).all<{ r2_key: string }>()).results.map(
    (row) => row.r2_key,
  );

describe("PUT /v1/artifacts/:id/og/:sha256", () => {
  it("is refused while the public link is off", async () => {
    const owner = await fixture.person("og-off");
    const id = await artifactFor(owner);
    const put = await putOg(owner, id, png(1));
    expect(put.status).toBe(409);
    expect(put.body.error).toBe("public_link_off");
    expect(await ogHash(id)).toBeNull();
  });

  it("takes only a PNG of at most 500 KB that hashes to its path", async () => {
    const owner = await fixture.person("og-shape");
    const id = await artifactFor(owner);
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const notPng = new TextEncoder().encode("<svg onload=alert(1)>");
    expect((await putOg(owner, id, notPng)).status).toBe(400);
    expect((await putOg(owner, id, png(2), "a".repeat(64))).status).toBe(400);
    expect((await putOg(owner, id, png(3, 500 * 1024 + 1))).status).toBe(413);
    expect((await putOg(owner, id, png(4), "NOT-A-HASH")).status).toBe(404);
    expect(await ogHash(id)).toBeNull();

    const first = await putOg(owner, id, png(5, 500 * 1024));
    expect(first.status).toBe(200);
    expect(await ogHash(id)).toBe(first.hash);
    const stored = await env.PAGES_BUCKET.get(`artifacts/${id}/og/${first.hash}.png`);
    expect(stored?.httpMetadata?.contentType).toBe("image/png");
    expect(stored?.size).toBe(500 * 1024);

    // The same image again changes nothing; a new one queues the old.
    expect((await putOg(owner, id, png(5, 500 * 1024))).status).toBe(200);
    expect(await queued(id)).toEqual([]);
    const second = await putOg(owner, id, png(6));
    expect(second.status).toBe(200);
    expect(await ogHash(id)).toBe(second.hash);
    expect(await queued(id)).toEqual([`artifacts/${id}/og/${first.hash}.png`]);

    // Deleting the artifact queues the current image too.
    expect((await send(owner, `/v1/artifacts/${id}`, "DELETE")).status).toBe(200);
    expect((await queued(id)).toSorted()).toEqual([`artifacts/${id}/og/${first.hash}.png`, `artifacts/${id}/og/${second.hash}.png`].toSorted());
  });

  it("is refused under takedown and for someone who cannot share the page", async () => {
    const org = await fixture.organization();
    await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["people", "team", "organization", "public_link"] });
    const pageId = newPageId();
    expect((await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Team"))])).status).toBe(200);
    const id = (await callJson<Reply>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: org.teamAdmin.token, device: org.teamAdmin.device })).body.artifact.id;
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}/grants/person/${encodeURIComponent(org.member.sub)}`, "PUT", { role: "editor" })).status).toBe(200);
    const editor = await putOg(org.member, id, png(7));
    expect([403, 404]).toContain(editor.status);
    expect(await ogHash(id)).toBeNull();

    // Org policy gates it like a link reset.
    expect((await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["people", "team", "organization"] })).status).toBe(200);
    const noLinks = await putOg(org.teamAdmin, id, png(9));
    expect(noLinks.status).toBe(403);
    expect(await ogHash(id)).toBeNull();
    expect((await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["people", "team", "organization", "public_link"], artifacts: "off" })).status).toBe(200);
    const off = await putOg(org.teamAdmin, id, png(10));
    expect(off.status).toBe(403);
    expect(await ogHash(id)).toBeNull();
    expect((await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifacts: "on" })).status).toBe(200);

    await env.DB.prepare("UPDATE artifacts SET takedown_at = ?2, takedown_reason = 'x' WHERE id = ?1").bind(id, new Date().toISOString()).run();
    expect((await putOg(org.teamAdmin, id, png(8))).status).toBe(403);
    expect(await ogHash(id)).toBeNull();
  });

  it("never orphans an image when uploads race or a commit fails", async () => {
    const owner = await fixture.person("og-race");
    const id = await artifactFor(owner);
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const base = await putOg(owner, id, png(20));
    expect(base.status).toBe(200);
    const real = env.PAGES_BUCKET.put.bind(env.PAGES_BUCKET);
    let during: (() => Promise<void>) | null = null;
    vi.spyOn(env.PAGES_BUCKET, "put").mockImplementation(async (...args: Parameters<R2Bucket["put"]>) => {
      const stored = await real(...args);
      const run = during;
      during = null;
      if (run) await run();
      return stored;
    });
    const ogKey = (hash: string) => `artifacts/${id}/og/${hash}.png`;

    // A second upload commits while the first is between R2 and D1: both
    // read the same row, and the loser is still queued.
    const raced: { status: number; hash: string }[] = [];
    during = async () => {
      raced.push(await putOg(owner, id, png(22)));
    };
    const winner = await putOg(owner, id, png(21));
    expect(winner.status).toBe(200);
    expect(raced.map((put) => put.status)).toEqual([200]);
    expect(await ogHash(id)).toBe(winner.hash);
    expect((await queued(id)).toSorted()).toEqual([ogKey(base.hash), ogKey(raced[0]?.hash ?? "")].toSorted());

    // A commit that fails (the link was reset meanwhile) queues the bytes it wrote.
    during = async () => {
      expect((await send(owner, `/v1/artifacts/${id}/link:reset`, "POST")).status).toBe(200);
    };
    const failed = await putOg(owner, id, png(23));
    expect(failed.status).toBe(409);
    expect(await ogHash(id)).toBe(winner.hash);
    expect(await queued(id)).toContain(ogKey(failed.hash));
    expect(await queued(id)).not.toContain(ogKey(winner.hash));

    // A failed upload of the image that became live meanwhile leaves it unqueued.
    during = async () => {
      expect((await putOg(owner, id, png(24))).status).toBe(200);
      expect((await send(owner, `/v1/artifacts/${id}/link:reset`, "POST")).status).toBe(200);
    };
    const same = await putOg(owner, id, png(24));
    expect(same.status).toBe(409);
    expect(await ogHash(id)).toBe(same.hash);
    expect(await queued(id)).not.toContain(ogKey(same.hash));
  });

  it("delete queues the image set after its row was read", async () => {
    const owner = await fixture.person("og-delete");
    const id = await artifactFor(owner);
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const late = "b".repeat(64);
    // Land the image between the delete's read and its batch.
    const db = env.DB as D1Database & { withSession?: (c: string) => D1Database };
    const session = db.withSession ? db.withSession("first-primary") : db;
    const batch = session.batch.bind(session);
    let armed = true;
    vi.spyOn(session, "batch").mockImplementation(async (statements) => {
      if (armed) {
        armed = false;
        await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(id, late).run();
      }
      return batch(statements);
    });
    if (db.withSession) vi.spyOn(db, "withSession").mockReturnValue(session);
    else vi.spyOn(db, "batch").mockImplementation(session.batch);
    expect((await send(owner, `/v1/artifacts/${id}`, "DELETE")).status).toBe(200);
    expect(armed).toBe(false);
    expect(await queued(id)).toEqual([`artifacts/${id}/og/${late}.png`]);
  });

  it("a publish with a new title or summary retires the image; the same title keeps it", async () => {
    const owner = await fixture.person("og-retitle");
    const id = await artifactFor(owner);
    const version = async (markdown: string, title: string, seq: number) => {
      const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown, schema: 1, title }));
      const hash = await sha256Hex(bytes);
      const response = await exports.default.fetch(
        new Request(`https://cloud.test/v1/artifacts/${id}/versions/${hash}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${owner.token}`,
            "x-bridge-device": owner.device,
            "content-type": "application/json",
            "x-bridge-room-seq": String(seq),
            "x-bridge-title": encodeURIComponent(title),
            "x-bridge-summary": encodeURIComponent("hello"),
          },
          body: bytes,
        }),
      );
      expect(response.status).toBeLessThan(300);
      return hash;
    };
    let current: string | null = null;
    const publish = async (hash: string) => {
      const set = await send(owner, `/v1/artifacts/${id}/current`, "POST", { hash, mode: "manual", expected_current_version: current });
      expect(set.status).toBe(200);
      current = hash;
    };
    await publish(await version("# Plan\n\nhello", "Plan", 1));
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const card = await putOg(owner, id, png(30));
    expect(card.status).toBe(200);

    await publish(await version("# Plan\n\nhello again", "Plan", 2));
    expect(await ogHash(id)).toBe(card.hash);
    expect(await queued(id)).toEqual([]);

    await publish(await version("# Renamed\n\nhello", "Renamed", 3));
    expect(await ogHash(id)).toBeNull();
    expect(await queued(id)).toEqual([`artifacts/${id}/og/${card.hash}.png`]);
  });
});
