/**
 * A12 part 4: artifact usage events in Analytics Engine. Each Worker-run
 * event writes one point with the agreed blobs and doubles; no binding writes
 * nothing, and a failing dataset never fails the request. Checks from
 * `testing/feat-artifacts.md` (A12 part 4 test plan).
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvent, type EventDataset } from "../src/artifact-events";
import { assetKey } from "../src/assets-presign";
import { sha256Hex } from "../src/bytes";
import { call, callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { now, orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

interface Point {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

class FakeDataset implements EventDataset {
  points: Point[] = [];
  writeDataPoint(point: Point): void {
    this.points.push(point);
  }
  of(event: string): Point[] {
    return this.points.filter((point) => point.blobs?.[1] === event);
  }
}

type AeEnv = { ARTIFACTS_AE?: EventDataset; ARTIFACTS_ENV?: string };

let key: SigningKey;
const fixture = orgFixture(() => key);
let dataset: FakeDataset;

beforeAll(async () => {
  key = await makeKey("events-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
  dataset = new FakeDataset();
  (env as AeEnv).ARTIFACTS_AE = dataset;
  (env as AeEnv).ARTIFACTS_ENV = "test";
});

afterEach(() => {
  (env as AeEnv).ARTIFACTS_AE = undefined;
  (env as AeEnv).ARTIFACTS_ENV = undefined;
  vi.restoreAllMocks();
});

async function page(who: SignedIn): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, who.ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  return pageId;
}

describe("recordEvent", () => {
  it("writes blobs, doubles and the owner index", () => {
    const fake = new FakeDataset();
    recordEvent({ ARTIFACTS_AE: fake, ARTIFACTS_ENV: "staging" }, "public_cache_miss", { owner: "own_1", org: null, status: 200, bytesOut: 512 });
    expect(fake.points).toEqual([{ blobs: ["staging", "public_cache_miss", "own_1", "none", "2xx"], doubles: [1, 512, 0, 0], indexes: ["own_1"] }]);
  });

  it("marks an unknown owner and environment, and writes nothing without a binding", () => {
    const fake = new FakeDataset();
    recordEvent({ ARTIFACTS_AE: fake }, "private_view", { org: "org_1" });
    expect(fake.points[0]).toEqual({ blobs: ["dev", "private_view", "-", "org_1", "-"], doubles: [1, 0, 0, 0], indexes: ["-"] });
    expect(() => recordEvent({}, "private_view")).not.toThrow();
  });

  it("swallows a failing write", () => {
    const throwing: EventDataset = {
      writeDataPoint() {
        throw new Error("dataset down");
      },
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(() => recordEvent({ ARTIFACTS_AE: throwing }, "ws_connect")).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("artifact_event_failed"));
  });
});

describe("cloud events", () => {
  it("records a bundle publish once, with its bytes, and not a repeat", async () => {
    const alice = await fixture.person("alice");
    const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${await page(alice)}/artifact`, { method: "POST", token: alice.token, device: alice.device });
    const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown: "hi", schema: 1, title: "Plan" }));
    const hash = await sha256Hex(bytes);
    const put = () =>
      exports.default.fetch(
        new Request(`https://cloud.test/v1/artifacts/${made.body.artifact.id}/versions/${hash}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${alice.token}`, "x-bridge-device": alice.device, "content-type": "application/json", "x-bridge-room-seq": "1" },
          body: bytes,
        }),
      );
    expect((await put()).status).toBe(201);
    expect((await put()).status).toBe(200);
    expect(dataset.of("bundle_publish")).toEqual([
      { blobs: ["test", "bundle_publish", alice.ownerId, "none", "2xx"], doubles: [1, 0, bytes.byteLength, 0], indexes: [alice.ownerId] },
    ]);
  });

  it("records an asset commit with its size", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sha = await sha256Hex(png);
    await env.DB.prepare(
      `INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at)
       VALUES (?1, ?2, 'image/png', 64, 'pending', ?3, ?4, ?5)`,
    )
      .bind(alice.ownerId, sha, alice.sub, new Date(Date.now() + 3_600_000).toISOString(), now())
      .run();
    await env.PAGES_BUCKET.put(assetKey(alice.ownerId, sha), png);
    const committed = await callJson(`/v1/pages/${pageId}/assets:commit`, { method: "POST", token: alice.token, device: alice.device, body: { sha256: sha } });
    expect(committed.status).toBe(200);
    expect(dataset.of("asset_commit")).toEqual([{ blobs: ["test", "asset_commit", alice.ownerId, "none", "2xx"], doubles: [1, 0, 64, 0], indexes: [alice.ownerId] }]);
  });

  it("records a live socket connect from the room", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    const upgraded = await call(`/v1/pages/${pageId}/ws`, { token: alice.token, device: alice.device, headers: { upgrade: "websocket" } });
    expect(upgraded.status).toBe(101);
    upgraded.webSocket?.accept();
    expect(dataset.of("ws_connect")).toEqual([{ blobs: ["test", "ws_connect", alice.ownerId, "none", "1xx"], doubles: [1, 0, 0, 0], indexes: [alice.ownerId] }]);
    upgraded.webSocket?.close(1000);
  });
});
